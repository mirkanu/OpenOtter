import { mkdir, open, stat, unlink, utimes } from "fs/promises";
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

/**
 * How long a lock may go WITHOUT A HEARTBEAT before another run may take
 * it over.
 *
 * This measures silence, not duration. The holder refreshes the lock's
 * timestamp every HEARTBEAT_MS; a lock that has not been refreshed for an
 * hour belongs to a run that is no longer running. A lock's AGE on its own
 * would be the wrong measure: a run fetching several large recordings can
 * legitimately hold the lock for longer than an hour, and taking the
 * lock from a run that is still working is exactly the overlap this lock
 * exists to prevent.
 */
const LOCK_STALE_MS = 60 * 60 * 1000;

/**
 * How often the holder refreshes the lock.
 *
 * Two minutes, so a lock has to miss thirty heartbeats before it is
 * considered abandoned. The interval can be overridden with
 * `INGEST_LOCK_HEARTBEAT_MS` — the verifier uses that to prove the
 * heartbeat works without waiting two minutes for it.
 */
const HEARTBEAT_MS = Math.max(
  1000,
  Number(process.env.INGEST_LOCK_HEARTBEAT_MS) || 2 * 60 * 1000
);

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

      // The heartbeat. The holder says "I am still here" by refreshing
      // the lock's timestamp. `unref` keeps the timer from holding the
      // process open on its own.
      const heartbeat = setInterval(() => {
        const now = new Date();
        utimes(lockPath, now, now).catch(() => {});
      }, HEARTBEAT_MS);
      if (typeof heartbeat.unref === "function") heartbeat.unref();

      let released = false;
      return {
        path: lockPath,
        async release() {
          if (released) return;
          released = true;
          clearInterval(heartbeat);
          await unlink(lockPath).catch(() => {});
        },
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;

      // The lock exists. If it has not been refreshed for long enough, it
      // belongs to a run that is no longer running, and the next run
      // takes it over.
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
          `[ingest] taking over a lock that has not been refreshed for ${Math.round(age / 1000)}s`
        );
        await unlink(lockPath).catch(() => {});
        continue;
      }

      return null;
    }
  }

  return null;
}
