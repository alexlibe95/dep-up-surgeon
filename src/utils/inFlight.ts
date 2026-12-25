/**
 * Files of the steps that are changing the project right now (an upgrade attempt, an override pin,
 * a dedupe). The CLI's signal handler restores them synchronously, so a cancelled run never leaves
 * a half-applied step behind.
 */
import fs from 'fs-extra';

export interface FileSnapshot {
  file: string;
  /** `null` when the file didn't exist; restoring then deletes whatever the step created. */
  content: Buffer | null;
}

/** Several at once with parallel installs. */
const inFlightSnapshots = new Set<FileSnapshot[]>();

export function restoreSnapshotSync(snaps: FileSnapshot[]): void {
  for (const { file, content } of snaps) {
    if (content) {
      fs.writeFileSync(file, content);
    } else {
      fs.rmSync(file, { force: true });
    }
  }
}

/** Register `snaps` for signal rollback while `fn` runs. */
export async function trackInFlight<T>(snaps: FileSnapshot[], fn: () => Promise<T>): Promise<T> {
  inFlightSnapshots.add(snaps);
  try {
    return await fn();
  } finally {
    inFlightSnapshots.delete(snaps);
  }
}

/**
 * Synchronously put back the files of every step that is mid-flight (for signal handlers).
 * Upgrades that already completed are kept. Returns how many steps were undone.
 */
export function rollbackInFlightAttemptsSync(): number {
  let count = 0;
  for (const snaps of inFlightSnapshots) {
    try {
      restoreSnapshotSync(snaps);
      count++;
    } catch {
      // best-effort: keep restoring the others
    }
  }
  inFlightSnapshots.clear();
  return count;
}
