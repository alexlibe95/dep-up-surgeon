/**
 * Runs stopped by a signal (Ctrl+C, a CI cancel, a closed terminal):
 *   - the CLI rolls back the upgrade in progress on SIGTERM and SIGHUP, removes its backup, and
 *     records the upgrades it kept so `undo` reverts them instead of an older run;
 *   - an override pin and a lockfile dedupe that are mid-flight are rolled back too;
 *   - child processes get no stdin, so a script that reads it can't hang the run.
 *
 * Hermetic: a local HTTP registry and a fake `npm` on PATH.
 */
import assert from 'node:assert';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = path.join(root, 'dist/cli.js');
const { rollbackInFlightAttemptsSync } = await import(path.join(root, 'dist/utils/inFlight.js'));
const { runOverrideFlow } = await import(path.join(root, 'dist/cli/overrideFlow.js'));
const { createRegistryCache } = await import(path.join(root, 'dist/utils/concurrency.js'));
const { runLockfileFix } = await import(path.join(root, 'dist/cli/lockfileFix.js'));

const posixOnly = { skip: process.platform === 'win32' && 'needs POSIX signals and a shebang npm' };

async function tempDir(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dus-interrupt-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

/** A directory holding an executable `npm` that runs `body`. */
async function fakeNpm(body) {
  const bin = await tempDir({ npm: `#!${process.execPath}\n${body}\n` });
  await fs.chmod(path.join(bin, 'npm'), 0o755);
  return bin;
}

/** Registry where every package has 1.0.0 and 2.0.0 (latest). */
async function registry(t) {
  const server = createServer((req, res) => {
    const name = decodeURIComponent(req.url.slice(1));
    const manifest = (version) => ({
      name,
      version,
      dist: { tarball: `http://127.0.0.1/${name}-${version}.tgz`, shasum: '0'.repeat(40) },
    });
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: '2.0.0' },
        versions: { '1.0.0': manifest('1.0.0'), '2.0.0': manifest('2.0.0') },
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/`;
}

// Writes the lockfile like npm would, then hangs once pkg-b is bumped.
const HANGING_NPM = `
const fs = require('node:fs');
const { dependencies } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
fs.writeFileSync('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies } } }));
if (dependencies['pkg-b'] !== '^1.0.0') {
  fs.writeFileSync('installing-b', '');
  setTimeout(() => {}, 60000);
}`;

for (const [signal, status] of [['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${signal} mid-install: rolls back the step, keeps and records the finished upgrade`, posixOnly, async (t) => {
    const deps = { 'pkg-a': '^1.0.0', 'pkg-b': '^1.0.0' };
    const lockBefore = JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: deps } } });
    const dir = await tempDir({
      'package.json': JSON.stringify({ name: 'app', dependencies: deps }, null, 2),
      'package-lock.json': lockBefore,
      '.npmrc': `registry=${await registry(t)}\n`,
    });
    const bin = await fakeNpm(HANGING_NPM);
    const child = spawn(
      process.execPath,
      [cli, '--cwd', dir, '--json', '--no-validate', '--link-groups', 'none'],
      { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const exited = once(child, 'exit');
    const deadline = Date.now() + 30_000;
    while (!(await fs.stat(path.join(dir, 'installing-b')).catch(() => null))) {
      assert.ok(Date.now() < deadline && child.exitCode === null, `never reached pkg-b: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill(signal);
    const [code] = await exited;

    assert.strictEqual(code, status, stderr);
    const kept = { 'pkg-a': '^2.0.0', 'pkg-b': '^1.0.0' };
    const readJson = async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
    assert.deepStrictEqual((await readJson('package.json')).dependencies, kept);
    assert.deepStrictEqual((await readJson('package-lock.json')).packages[''].dependencies, kept);
    assert.deepStrictEqual((await fs.readdir(dir)).filter((f) => f.endsWith('.bak')), []);

    const cache = 'node_modules/.cache/dep-up-surgeon';
    const last = await readJson(`${cache}/last-run.json`);
    assert.strictEqual(last.interrupted, true);
    assert.deepStrictEqual(last.upgraded.map((r) => [r.name, r.from, r.to]), [['pkg-a', '^1.0.0', '^2.0.0']]);
    assert.strictEqual(last.lockfiles.length, 1);
    assert.strictEqual(await fs.readFile(path.join(dir, last.lockfiles[0].backup), 'utf8'), lockBefore);
  });
}

test('an override pin that is mid-install is rolled back by the signal handler', async () => {
  const pkgText = '{\n  "name": "app",\n  "dependencies": {}\n}\n';
  const cwd = await tempDir({ 'package.json': pkgText, 'package-lock.json': '{"before":true}' });
  const file = (name) => fs.readFile(path.join(cwd, name), 'utf8');
  const seen = [];
  await runOverrideFlow({
    cwd,
    manager: 'npm',
    advisories: [],
    upgradedNames: new Set(),
    directDepNames: new Set(),
    manualOverrides: [{ chain: ['foo'], range: '1.2.3', source: 'foo@1.2.3' }],
    json: true,
    installer: async () => {
      if (seen.length === 0) {
        await fs.writeFile(path.join(cwd, 'package-lock.json'), '{"after":true}');
        seen.push(await file('package.json'), rollbackInFlightAttemptsSync());
        seen.push(await file('package.json'), await file('package-lock.json'));
      }
      return { ok: true, output: '', exitCode: 0, command: 'npm install' };
    },
  });
  assert.match(seen[0], /"foo": "1\.2\.3"/, 'the pin was on disk while installing');
  assert.deepStrictEqual(seen.slice(1), [1, pkgText, '{"before":true}']);
  assert.strictEqual(rollbackInFlightAttemptsSync(), 0, 'nothing stays registered afterwards');
});

test('a dedupe that is not validated yet is rolled back by the signal handler', posixOnly, async () => {
  const before = '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0"}}}';
  const cwd = await tempDir({ 'package.json': '{"name":"app"}', 'package-lock.json': before });
  const bin = await fakeNpm(
    `require('node:fs').writeFileSync('package-lock.json', '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.1.0"}}}');`,
  );
  const originalPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  const registryCache = createRegistryCache();
  registryCache.latest.set('a', Promise.resolve('1.1.0'));
  let duringValidation;
  try {
    await runLockfileFix({
      cwd,
      manager: 'npm',
      json: true,
      registryCache,
      runValidator: async () => {
        const undone = rollbackInFlightAttemptsSync();
        duringValidation = [undone, await fs.readFile(path.join(cwd, 'package-lock.json'), 'utf8')];
        return { ok: true };
      },
    });
  } finally {
    process.env.PATH = originalPath;
  }
  assert.deepStrictEqual(duringValidation, [1, before]);
});

test('a validator that reads stdin gets end-of-file instead of hanging', async () => {
  const cwd = await tempDir({ 'package.json': '{"name":"app"}' });
  // In a child, so a regression fails this test instead of hanging the suite.
  const script = `
    const { validateProject } = await import(${JSON.stringify(new URL('../../dist/core/validator.js', import.meta.url).href)});
    const command = 'node -e "process.stdin.resume().on(\\'end\\', () => process.exit(0))"';
    const r = await validateProject(${JSON.stringify(cwd)}, { name: 'app' }, { command, source: 'cli' });
    process.exit(r.ok ? 0 : 1);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'ignore', 'inherit'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  const [code, signal] = await once(child, 'exit');
  clearTimeout(timer);
  assert.deepStrictEqual([code, signal], [0, null]);
});
