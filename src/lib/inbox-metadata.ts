import { getDatabase } from "./database";

/**
 * What a transport knows about a recording that the audio does not.
 *
 * The inbox is the app's only ingest interface: a transport drops a file in
 * and the ingest takes it from there. The ingest is deliberately blind to
 * where a file came from — but it is not blind to everything about it.
 *
 * Some transports know when a recording was made and the audio does not
 * say. Voice Recorder Pro's M4A carries no usable date: its `mvhd`
 * timestamps are garbage and `music-metadata` reads none. The phone
 * transport therefore reads the time out of the file name the recorder
 * sends and leaves it here, beside the file, for the ingest to pick up.
 *
 * The row is keyed by the inbox file name — the name the transport gave
 * the file — and is deleted once the recording has been taken in. A file
 * with no row is the ordinary case: the ingest falls back to the audio's
 * own metadata, exactly as it always did.
 */
export interface InboxMetadata {
  /** The inbox file name: `<transport id>__<original name>`. */
  filename: string;
  /** When the recording was made, as an ISO 8601 instant in UTC. */
  recorded_at: string;
}

/**
 * Records what a transport knows about a file it has put in the inbox.
 *
 * The row is written before the file is renamed into place, so the ingest
 * can never see a file whose metadata is not there yet.
 */
export function recordInboxMetadata(
  filename: string,
  recordedAt: string,
): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO inbox_metadata (filename, recorded_at, created_at, updated_at)
     VALUES (?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(filename) DO UPDATE SET
       recorded_at = excluded.recorded_at,
       created_at  = datetime('now'),
       updated_at  = datetime('now')`,
  ).run(filename, recordedAt);
}

/** The metadata for an inbox file, if the transport left any. */
export function readInboxMetadata(
  filename: string,
): InboxMetadata | undefined {
  const db = getDatabase();
  const row = db
    .prepare("SELECT filename, recorded_at FROM inbox_metadata WHERE filename = ?")
    .get(filename) as { filename: string; recorded_at: string } | undefined;
  if (!row) return undefined;
  return { filename: row.filename, recorded_at: row.recorded_at };
}

/**
 * Forgets the metadata for a file the ingest has taken in.
 *
 * The row has done its work once the recording is stored, and leaving it
 * behind would let a file that arrives again under the same name inherit a
 * date that is no longer true.
 */
export function deleteInboxMetadata(filename: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM inbox_metadata WHERE filename = ?").run(filename);
}

/**
 * Removes the rows of files that are gone.
 *
 * A row is written before the file is renamed into place, so a transport
 * that died between the two leaves a row for a file that never arrives.
 * Such a row is harmless — nothing reads it — but it should not
 * accumulate.
 *
 * A file that is still in the inbox keeps its row, however old it is: it
 * may yet be taken in.
 */
export function purgeStaleInboxMetadata(
  keep: string[],
  olderThanDays = 1,
): number {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT filename FROM inbox_metadata
       WHERE created_at < datetime('now', ?)`,
    )
    .all(`-${olderThanDays} day`) as Array<{ filename: string }>;

  const kept = new Set(keep);
  let removed = 0;
  for (const row of rows) {
    if (kept.has(row.filename)) continue;
    db.prepare("DELETE FROM inbox_metadata WHERE filename = ?").run(
      row.filename,
    );
    removed++;
  }
  return removed;
}
