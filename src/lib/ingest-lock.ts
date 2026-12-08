import { mkdir, open, stat, unlink } from "fs/promises";
import path from "path";
import { INGEST_INBOX_DIR } from "./upload-paths";

/**
 * The ingest lock.
 *
 * The scheduler calls the ingest route every five minutes. A large
 * recording — the four-hour one is 117 MB — can take longer than that to
 * fetch from Drive, so two runs can overlap. Two runs over the same Drive
 * folder would fetch the same file twice and race each other into the
 * same inbox path.
 *
 * The lock is a file, created exclusively: `open(path, "wx")` succeeds for
 * one caller and fails for every other. It is hidden, so the inbox scan
 * ignores it, and it lives in the inbox, so it is on the same filesystem
 * as the files it protects.
 *
 * A lock left behind by a run that was killed is taken over once it is
 * old enough. Without that, a crashed run would stop the ingest for good.
 */

/** How long a lock may be held before another run may take it over. */
const LOCK_STALE_MS = 60 * 60 * 1000;

const LOCK_NAME = ".ingest.lock";

export interface IngestLock {
  /** The path the lock is held at. */
  path: string;
  /** Releases the lock. Safe to call more than once. */
  release(): Promise<void>;
}

/**
 * Takes the ingest lock, or returns null when another run holds it.
 *
 * The returned lock must be released when the run is done.
 */
export async function acquireIngestLock(): Promise<IngestLock | null> {
  const lockPath = path.join(INGEST_INBOX_DIR, LOCK_NAME);

  // The inbox is the app's own directory, so the app creates it. Without
  // this the very first run fails to take the lock, because there is
  // nowhere to put it.
  await mkdir(INGEST_INBOX_DIR, { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx");
      await handle.writeFile(
        `${process.pid} ${new Date().toISOString()}\n`,
        "utf8"
      );
      await handle.close();

      let released = false;
      return {
        path: lockPath,
        async release() {
          if (released) return;
          released = true;
          await unlink(lockPath).catch(() => {});
        },
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;

      // The lock exists. If it is old enough, it belongs to a run that died,
      // and the next run takes it over.
      let age = 0;
      try {
        const info = await stat(lockPath);
        age = Date.now() - info.mtimeMs;
      } catch {
        // The lock vanished between the two calls — try again.
        continue;
      }

      if (age > LOCK_STALE_MS && attempt === 0) {
        console.warn(
          `[ingest] taking over a lock that is ${Math.round(age / 1000)}s old`
        );
        await unlink(lockPath).catch(() => {});
        continue;
      }

      return null;
    }
  }

  return null;
}

/**
 * Whether another run holds the lock.
 *
 * A convenience for the caller that wants to say so in its report.
 */
export async function ingestLockIsHeld(): Promise<boolean> {
  try {
    await stat(path.join(INGEST_INBOX_DIR, LOCK_NAME));
    return true;
  } catch {
    return false;
  }
}
