/**
 * Apply package-manager overrides (`overrides` / `pnpm.overrides` / `resolutions`) for
 * transitive CVEs that the main upgrade loop cannot fix by bumping a direct dependency.
 *
 * Invocation order (in `cli.ts`):
 *
 *   1. `--security-only` runs `<manager> audit --json` → produces `SecurityAdvisory[]`.
 *   2. The normal upgrade loop runs. It only touches direct deps, so any advisory whose
 *      `name` is NOT a direct dependency of any workspace remains unresolved.
 *   3. **This module kicks in** when `--apply-overrides` is set: for every unresolved
 *      advisory with a `recommendedVersion`, it writes a one-line override pinning that
 *      package to the safe version, runs install + validator, and rolls back on failure.
 *      With npm it first tries `npm update <name>`: when the refreshed lockfile no longer
 *      holds a vulnerable copy and the validator passes, no override is written at all.
 *
 * Design notes:
 *   - **Sequential by design.** Overrides interact with the lockfile; running two installs
 *     in parallel in the same cwd would clobber each other. We also want the validator to
 *     verify the cumulative state after each pin, so "install after each override" is correct.
 *   - **Rollback on validator failure.** If the install succeeds but the validator fails, we
 *     put back the exact bytes of every file the write could touch (package.json,
 *     pnpm-workspace.yaml for pnpm, and every root lockfile) AND re-run install, so a pin the
 *     user already had is restored rather than deleted and the rejected version doesn't stay
 *     locked. If the rollback install itself fails, we surface
 *     that in the record too and keep going — one broken pin shouldn't strand every other one.
 *   - Never fatal. The returned `OverrideFlowResult` lists every attempt so the JSON consumer
 *     (and the summary writer) can render exactly what happened.
 *   - Uses the existing `runInstall` + validator utilities; this is a thin orchestrator.
 */
import path from 'node:path';
import { execa } from 'execa';
import fs from 'fs-extra';
import semver from 'semver';
import type { SecurityAdvisory } from '../core/audit.js';
import { ROOT_LOCKFILE_NAMES, type PackageManager } from '../core/workspaces.js';
import { runInstall, type InstallResult } from '../utils/npm.js';
import { trackInFlight, type FileSnapshot } from '../utils/inFlight.js';
import { log } from '../utils/logger.js';
import {
  applyOverrideToFile,
  overrideFieldFor,
  readOverrides,
  type OverrideField,
  type OverrideEntry,
} from '../utils/overrides.js';
import { parseLockfileInstalledVersions } from './lockfileFix.js';

export interface OverrideAttemptRecord {
  name: string;
  severity: 'low' | 'moderate' | 'high' | 'critical';
  ids: string[];
  url?: string;
  title?: string;
  /** The pin we wrote (undefined when we skipped). */
  applied?: string;
  /** The previous pin, if any. */
  previous?: string;
  /**
   * Full parent chain for parent-scoped pins, outermost → leaf. Omitted for flat pins
   * (equivalent to `chain: [name]`). Included in the report so consumers know which exact
   * slot in the overrides block was touched.
   */
  chain?: string[];
  /**
   * How this attempt was triggered. `advisory` = fed in by `--security-only` audit; `manual`
   * = user-supplied via `--override` CLI flag or `.dep-up-surgeonrc` `overrides` policy.
   * Consumers can render the two lists separately (e.g. manual overrides don't map to a CVE).
   */
  source: 'advisory' | 'manual';
  /**
   * Human-readable reason the manual pin exists (e.g. `"CVE-2025-1234"`, `"awaiting upstream
   * PR #123"`). Populated only for pins sourced from the rc policy; CLI-only pins have no
   * reason attached. Rendered verbatim in the JSON report and the markdown summary so
   * reviewers see the "why" next to the "what" without grepping commit messages.
   */
  policyReason?: string;
  /** Field we touched (`overrides` / `pnpm.overrides` / `resolutions`). */
  field: OverrideField;
  /**
   * How the advisory was fixed. `lockfile-update` = `npm update <name>` moved every installed
   * copy out of the vulnerable range, so no pin was written (`applied` then lists the installed
   * versions). Absent = `override`, a pin in `field`.
   */
  method?: 'lockfile-update' | 'override';
  /** True when the write, install, AND validator all succeeded. */
  ok: boolean;
  /** True when we skipped without writing (already-safe, no recommended version, etc.). */
  skipped: boolean;
  /** Short reason on skip / failure. */
  reason?: string;
  /** Captured install log tail when the install OR validator failed (for surfacing in report). */
  installLog?: string;
  /** True when a rollback was performed. */
  rolledBack?: boolean;
}

/**
 * User-supplied override pin (from `--override` CLI flag or similar). Unlike advisory-driven
 * pins, these carry an arbitrary parent chain and no CVE metadata. They run through the same
 * write + install + validator + rollback cycle so a manual pin can't wreck the workspace.
 */
export interface ManualOverrideSpec {
  /** Parent chain + leaf, outermost → leaf (`[name]` for flat pins). */
  chain: string[];
  /** Version / range to pin. */
  range: string;
  /** Original user-supplied selector string, for error messages and the report. */
  source?: string;
  /**
   * Optional human-readable reason for the pin. When provided, it's threaded into the
   * attempt record's `policyReason` so the JSON report + summary can render it alongside
   * the pinned package. Used by rc-sourced overrides to surface CVE IDs / vendor guidance.
   */
  reason?: string;
}

export interface OverrideFlowOptions {
  /** Workspace root. Every override write and `runInstall` happens here. */
  cwd: string;
  /** Detected package manager. Determines the override field + install args. */
  manager: PackageManager;
  /** All advisories from the audit. Filtered by `isTransitiveOnly` internally. */
  advisories: SecurityAdvisory[];
  /** Set of package names that have already been upgraded by the direct-dep loop. */
  upgradedNames: Set<string>;
  /** Set of package names present as direct dependencies in any workspace's package.json. */
  directDepNames: Set<string>;
  /**
   * Optional validator runner. Signature matches the engine's own `runValidator` but we keep
   * it injected to avoid a dependency on the full upgrade engine state. Return `{ ok, diag? }`.
   */
  runValidator?: () => Promise<{ ok: boolean; message?: string }>;
  /** When true, overwrite an existing override that conflicts with the target. Default: false. */
  overwriteConflicts?: boolean;
  /** When true, don't actually write / install — just plan and record what would happen. */
  dryRun?: boolean;
  /** True when the CLI is in `--json` mode: suppress human-readable progress log lines. */
  json?: boolean;
  /**
   * User-supplied parent-scoped or flat pins (via `--override` CLI flag). These run AFTER
   * the advisory-driven pins in the same loop so they share the install + validator +
   * rollback machinery. A failure here never touches advisory results.
   */
  manualOverrides?: ManualOverrideSpec[];
  /**
   * Optional install runner override. Kept as an injection point so tests can exercise the
   * write + rollback cycle without actually shelling out.
   */
  installer?: typeof runInstall;
  /** Test hook for the npm lockfile-only refresh (default: `npm update <name>` in `cwd`). */
  lockfileUpdater?: (cwd: string, name: string) => Promise<InstallResult>;
  /** Array to collect the attempts in, so a caller stopped midway knows which pins were kept. */
  attempts?: OverrideAttemptRecord[];
}

export interface OverrideFlowResult {
  /** Every advisory we considered, including skips. */
  attempts: OverrideAttemptRecord[];
}

/**
 * Run the full override flow. Returns a structured result; never throws. The final
 * `package.json` / lockfile state reflects every successful write (rolled-back failures are
 * left in the original state).
 */
export async function runOverrideFlow(opts: OverrideFlowOptions): Promise<OverrideFlowResult> {
  const attempts = opts.attempts ?? [];
  const field = overrideFieldFor(opts.manager);
  const pkgJson = path.join(opts.cwd, 'package.json');

  // Only consider advisories whose package is NOT a direct dep AND was NOT already touched by
  // the main upgrade loop. These are the pure-transitive CVEs that overrides exist to fix.
  const targets = opts.advisories.filter(
    (a) =>
      !opts.directDepNames.has(a.name) &&
      !opts.upgradedNames.has(a.name),
  );

  const hasManual = (opts.manualOverrides?.length ?? 0) > 0;
  if (targets.length === 0 && !hasManual) {
    return { attempts };
  }

  if (targets.length > 0 && !opts.json) {
    log.info(
      `--apply-overrides: ${targets.length} transitive advisor${targets.length === 1 ? 'y' : 'ies'} to pin (${targets.map((t) => t.name).slice(0, 5).join(', ')}${targets.length > 5 ? ', ...' : ''})`,
    );
  }

  for (const adv of targets) {
    const rec: OverrideAttemptRecord = {
      name: adv.name,
      severity: adv.severity,
      ids: adv.ids,
      field,
      ok: false,
      skipped: false,
      source: 'advisory',
    };
    if (adv.url) rec.url = adv.url;
    if (adv.title) rec.title = adv.title;

    const target = adv.recommendedVersion;
    if (!target) {
      rec.skipped = true;
      rec.reason = 'audit did not provide a fixed version';
      attempts.push(rec);
      continue;
    }

    const files = await snapshotFiles(touchableFiles(opts, pkgJson));
    if (await trackInFlight(files, () => tryLockfileUpdate(rec, adv, opts, pkgJson))) {
      attempts.push(rec);
      continue;
    }
    await processPin(
      rec,
      { name: adv.name, range: target },
      opts,
      pkgJson,
      `--apply-overrides`,
      adv.vulnerableRange,
    );
    attempts.push(rec);
  }

  // Manual --override pins: processed AFTER advisories so any audit-driven pin that clears a
  // path is visible first. Manual pins share the same install + validator + rollback loop.
  if (opts.manualOverrides && opts.manualOverrides.length > 0) {
    if (!opts.json) {
      log.info(
        `--override: ${opts.manualOverrides.length} manual pin${opts.manualOverrides.length === 1 ? '' : 's'} to apply`,
      );
    }
    for (const spec of opts.manualOverrides) {
      if (spec.chain.length === 0) continue;
      const name = spec.chain[spec.chain.length - 1]!;
      const parentChain = spec.chain.slice(0, -1);
      const rec: OverrideAttemptRecord = {
        name,
        severity: 'low',
        ids: [],
        field,
        ok: false,
        skipped: false,
        source: 'manual',
      };
      if (spec.chain.length > 1) rec.chain = [...spec.chain];
      if (spec.source) rec.title = spec.source;
      if (spec.reason) rec.policyReason = spec.reason;
      const entry: OverrideEntry = { name, range: spec.range };
      if (parentChain.length > 0) entry.parentChain = parentChain;
      await processPin(rec, entry, opts, pkgJson, `--override`);
      attempts.push(rec);
    }
  }

  return { attempts };
}

/**
 * Shared write + install + validate + rollback cycle used for BOTH advisory pins and
 * manual pins. Mutates `rec` in place: callers push it into `attempts` regardless of
 * outcome. Returns nothing — every outcome is captured on `rec`.
 */
async function processPin(
  rec: OverrideAttemptRecord,
  entry: OverrideEntry,
  opts: OverrideFlowOptions,
  pkgJson: string,
  logTag: string,
  vulnerableRange?: string,
): Promise<void> {
  const label =
    entry.parentChain && entry.parentChain.length > 0
      ? `${[...entry.parentChain, entry.name].join('>')}`
      : entry.name;

  if (opts.dryRun) {
    rec.skipped = true;
    rec.reason = 'dry-run';
    rec.applied = entry.range;
    return;
  }

  // Snapshot before writing so a rollback restores exactly what the user had (their own pin,
  // their formatting, the versions their lockfile resolved) instead of deleting the entry.
  const snapshot = await snapshotFiles(touchableFiles(opts, pkgJson));
  // Registered while it runs: a cancelled run must not keep a pin nothing validated.
  await trackInFlight(snapshot, () => writeAndCheckPin(rec, entry, opts, pkgJson, logTag, label, snapshot, vulnerableRange));
}

async function writeAndCheckPin(
  rec: OverrideAttemptRecord,
  entry: OverrideEntry,
  opts: OverrideFlowOptions,
  pkgJson: string,
  logTag: string,
  label: string,
  snapshot: FileSnapshot[],
  vulnerableRange: string | undefined,
): Promise<void> {
  const applied = await applyOverrideToFile({
    packageJsonPath: pkgJson,
    manager: opts.manager,
    entry,
    ...(opts.overwriteConflicts ? { overwriteConflicts: true } : {}),
    ...(vulnerableRange ? { vulnerableRange } : {}),
  });
  if (!applied.ok) {
    rec.skipped = true;
    rec.reason = applied.reason;
    if (applied.previous) rec.previous = applied.previous;
    return;
  }
  if (!applied.written) {
    rec.skipped = true;
    rec.ok = true;
    rec.reason = applied.reason ?? 'already satisfies target';
    if (applied.applied) rec.applied = applied.applied;
    if (applied.previous) rec.previous = applied.previous;
    return;
  }
  rec.applied = applied.applied ?? entry.range;
  if (applied.previous) rec.previous = applied.previous;

  if (!opts.json) {
    log.info(
      `${logTag}: pinning ${label} → ${entry.range} and running ${opts.manager} install`,
    );
  }
  const installer = opts.installer ?? runInstall;
  const install = await installer(opts.cwd, opts.manager, {});
  if (!install.ok) {
    rec.installLog = tailOutput(install);
    const rb = await rollback(snapshot, opts, label);
    rec.rolledBack = rb.rolledBack;
    rec.reason = `install failed after override (exit ${install.exitCode})`;
    return;
  }

  if (opts.runValidator) {
    const v = await opts.runValidator();
    if (!v.ok) {
      if (v.message) rec.installLog = v.message;
      const rb = await rollback(snapshot, opts, label);
      rec.rolledBack = rb.rolledBack;
      rec.reason = `validator failed after override: ${v.message ?? 'non-zero exit'}`;
      return;
    }
  }

  rec.ok = true;
  if (!opts.json) {
    log.success(`${logTag}: pinned ${label}@${entry.range}`);
  }
}

/**
 * npm only: try fixing a transitive advisory without an override. `npm update <name>` refreshes
 * the lockfile within the ranges its dependents already allow; when no installed copy is left in
 * the vulnerable range and the validator passes, the attempt is recorded as fixed with
 * `method: 'lockfile-update'`. Any other outcome puts package.json + the lockfiles back
 * byte-for-byte (and reinstalls) and returns false so the caller writes the override pin.
 * Skipped when the vulnerable range is unknown (nothing to check against) or a pin for the
 * package already exists (it decides the version, not the lockfile).
 */
async function tryLockfileUpdate(
  rec: OverrideAttemptRecord,
  adv: SecurityAdvisory,
  opts: OverrideFlowOptions,
  pkgJson: string,
): Promise<boolean> {
  const vulnerable = adv.vulnerableRange && semver.validRange(adv.vulnerableRange);
  if (opts.manager !== 'npm' || opts.dryRun || !vulnerable) return false;
  try {
    const pkg = JSON.parse(await fs.readFile(pkgJson, 'utf8')) as unknown;
    const { entries } = readOverrides(pkg, 'npm');
    if (entries.some((e) => e.chain.length === 1 && e.name === adv.name)) {
      return false;
    }
  } catch {
    return false;
  }

  const snapshot = await snapshotFiles([pkgJson, ...rootLockfiles(opts.cwd)]);
  // A failed update may have left node_modules half-written, so it always reinstalls; otherwise
  // only a changed file needs putting back (the override path reinstalls anyway).
  const giveUp = async (why: string, failed = false): Promise<false> => {
    if (failed || (await snapshotChanged(snapshot))) await rollback(snapshot, opts, adv.name);
    if (!opts.json) {
      log.dim(`--apply-overrides: npm update ${adv.name} ${why}; pinning an override instead`);
    }
    return false;
  };

  if (!opts.json) {
    log.info(`--apply-overrides: trying \`npm update ${adv.name}\` before pinning an override`);
  }
  const updater = opts.lockfileUpdater ?? runNpmUpdate;
  const update = await updater(opts.cwd, adv.name);
  if (!update.ok) return giveUp(`exited ${update.exitCode}`, true);

  const installed = await lockedVersions(opts.cwd, adv.name);
  if (!installed || installed.length === 0) {
    return giveUp(`left no ${adv.name} entry in the lockfile to check`);
  }
  const stillVulnerable = installed.filter((v) =>
    semver.satisfies(v, vulnerable, { includePrerelease: true }),
  );
  if (stillVulnerable.length > 0) {
    return giveUp(`kept vulnerable ${stillVulnerable.join(', ')}`);
  }

  const changed = await snapshotChanged(snapshot);
  if (changed && opts.runValidator) {
    const v = await opts.runValidator();
    if (!v.ok) return giveUp(`failed the validator (${v.message ?? 'non-zero exit'})`);
  }
  rec.method = 'lockfile-update';
  rec.applied = installed.join(', ');
  rec.ok = true;
  if (!changed) {
    // The tree already resolved a fixed version (e.g. the direct upgrades pulled it in).
    rec.skipped = true;
    rec.reason = 'no installed copy is in the vulnerable range';
    return true;
  }
  if (!opts.json) {
    log.success(`--apply-overrides: npm update ${adv.name} moved it to ${rec.applied}; no override needed`);
  }
  return true;
}

async function runNpmUpdate(cwd: string, name: string): Promise<InstallResult> {
  const args = ['update', name];
  const r = await execa('npm', args, { cwd, reject: false, all: true, stdin: 'ignore' });
  return {
    ok: r.exitCode === 0,
    output: [r.stdout, r.stderr].filter(Boolean).join('\n'),
    exitCode: r.exitCode ?? 1,
    command: `npm ${args.join(' ')}`,
  };
}

/** Every version of `name` npm's lockfile holds, ascending; `undefined` without a lockfile. */
async function lockedVersions(cwd: string, name: string): Promise<string[] | undefined> {
  // npm reads npm-shrinkwrap.json in preference to package-lock.json.
  for (const file of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const raw = await fs.readFile(path.join(cwd, file), 'utf8').catch(() => undefined);
    if (raw === undefined) continue;
    const versions = [...(parseLockfileInstalledVersions(raw, 'npm').get(name) ?? [])];
    return versions.filter((v) => semver.valid(v)).sort(semver.compare);
  }
  return undefined;
}

/** Every file a pin (or `npm update`) and its install can change. */
function touchableFiles(opts: OverrideFlowOptions, pkgJson: string): string[] {
  const workspaceYaml =
    opts.manager === 'pnpm' ? [path.join(path.dirname(pkgJson), 'pnpm-workspace.yaml')] : [];
  return [pkgJson, ...workspaceYaml, ...rootLockfiles(opts.cwd)];
}

/** Root lockfiles of every manager: an install can create or rewrite any of them. */
function rootLockfiles(cwd: string): string[] {
  return ROOT_LOCKFILE_NAMES.map((file) => path.join(cwd, file));
}

async function snapshotChanged(snapshot: FileSnapshot[]): Promise<boolean> {
  for (const { file, content } of snapshot) {
    const current = await fs.readFile(file).catch(() => undefined);
    if (content ? !current?.equals(content) : current !== undefined) return true;
  }
  return false;
}

async function snapshotFiles(files: string[]): Promise<FileSnapshot[]> {
  return Promise.all(
    files.map(async (file) => ({ file, content: await fs.readFile(file).catch(() => null) })),
  );
}

/**
 * Put back the exact bytes of every file the attempt could have touched — including the
 * lockfiles, which would otherwise keep the rejected version locked through the reinstall — then
 * re-run install so the workspace ends up in the state the user had before the attempt. Restoring
 * bytes rather than deleting the entry we wrote keeps a pre-existing pin and the file's formatting
 * intact; a lockfile the attempt created is deleted.
 * Install failures during rollback are logged but don't crash the flow — the next override
 * attempt will run whatever state we're in.
 */
async function rollback(
  snapshot: FileSnapshot[],
  opts: OverrideFlowOptions,
  label: string,
): Promise<{ rolledBack: boolean; reinstallOk: boolean }> {
  for (const { file, content } of snapshot) {
    try {
      const current = await fs.readFile(file).catch(() => undefined);
      if (!content) {
        if (current !== undefined) await fs.remove(file);
      } else if (!current?.equals(content)) {
        await fs.writeFile(file, content);
      }
    } catch (e) {
      if (!opts.json) {
        log.warn(
          `rollback: could not restore ${path.basename(file)} for ${label}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return { rolledBack: false, reinstallOk: false };
    }
  }
  const installer = opts.installer ?? runInstall;
  const reinstall = await installer(opts.cwd, opts.manager, {});
  if (!reinstall.ok && !opts.json) {
    log.warn(
      `rollback: re-install after restoring the pre-override state for ${label} exited ${reinstall.exitCode}; workspace may need manual cleanup.`,
    );
  }
  return { rolledBack: true, reinstallOk: reinstall.ok };
}

/** Last ~20 lines of the install output, for surfacing in the structured report. */
function tailOutput(install: InstallResult): string {
  if (install.output && install.output.trim().length > 0) {
    const lines = install.output.split(/\r?\n/).slice(-20);
    return lines.join('\n');
  }
  return `install failed (exit ${install.exitCode})`;
}

/**
 * Build the set of direct-dependency names from a target's package.json. Used by cli.ts to
 * decide which advisories are transitive-only. Covers `dependencies`, `devDependencies`,
 * `optionalDependencies`, and `peerDependencies`.
 */
export async function collectDirectDepNames(pkgJsonPath: string): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const raw = await fs.readFile(pkgJsonPath, 'utf8');
    const pkg = JSON.parse(raw) as Record<string, unknown>;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const block = pkg[field];
      if (block && typeof block === 'object') {
        for (const name of Object.keys(block as Record<string, unknown>)) {
          out.add(name);
        }
      }
    }
  } catch {
    // best-effort — empty set is a safe default (treats everything as transitive, which will
    // just cause extra no-op override writes, never data loss).
  }
  return out;
}
