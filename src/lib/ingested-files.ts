import { getDatabase } from "./database";

/**
 * The record of what the ingest has taken in.
 *
 * One row per file the ingest has handled. The table is what makes the
 * ingest idempotent: a file that has been taken in is not taken in again,
 * however many times it arrives and whatever it is called.
 *
 * Two keys, two different questions:
 *
 *   - the Drive id answers "have I seen THIS FILE before?". It is cheap
 *     (a lookup, before a transfer) and it is what the Drive transport's
 *     skip check uses. It is not the authority, because a recording can
 *     be exported twice and the two exports have different ids.
 *
 *   - the SHA-256 of the bytes answers "have I transcribed THESE BYTES
 *     before?". It is the authority. Two files with the same bytes are
 *     one recording, whatever they are called and wherever they came
 *     from.
 *
 * The status column says how far a file has got:
 *
 *   'transferring' the transport has claimed the file and is fetching it.
 *                   A run that died here is retried: the claim is not a
 *                   promise that the file arrived.
 *   'copied'       the file is in the inbox and has not been transcribed.
 *   'ingested'     the file has been submitted for transcription.
 *
 * The middle two states exist because this app runs on a shared, small
 * box that has killed its own processes before. A row that said only
 * "seen" or only "done" would either re-transfer a file forever or lose
 * one.
 */

export type IngestStatus = "transferring" | "copied" | "ingested";

export interface IngestedFile {
  id: number;
  drive_id: string | null;
  sha256: string | null;
  source_path: string | null;
  local_path: string | null;
  filename: string | null;
  status: IngestStatus;
  ingested_at: string | null;
}

interface IngestedFileRow {
  id: number;
  drive_id: string | null;
  sha256: string | null;
  source_path: string | null;
  local_path: string | null;
  filename: string | null;
  status: string;
  ingested_at: string | null;
}

function toIngestedFile(row: IngestedFileRow | undefined): IngestedFile | undefined {
  if (!row) return undefined;
  return {
    id: row.id,
    drive_id: row.drive_id,
    sha256: row.sha256,
    source_path: row.source_path,
    local_path: row.local_path,
    filename: row.filename,
    status: row.status as IngestStatus,
    ingested_at: row.ingested_at,
  };
}

/** The row for a Drive file id, if this app has seen that file before. */
export function findByDriveId(driveId: string): IngestedFile | undefined {
  const db = getDatabase();
  const row = db
    .prepare("SELECT * FROM ingested_files WHERE drive_id = ? LIMIT 1")
    .get(driveId) as IngestedFileRow | undefined;
  return toIngestedFile(row);
}

/**
 * The row for a file already sitting at a path on this host.
 *
 * Used to recover a file whose ingest was interrupted: the transport's
 * claim and the inbox tell the same story, whichever one is read first.
 *
 * Two rows can share a path — the same bytes under two Drive ids are one
 * file at one content-addressed path — so the oldest row wins. Which one
 * is picked does not matter: the rows describe the same bytes.
 */
export function findByLocalPath(localPath: string): IngestedFile | undefined {
  const db = getDatabase();
  const row = db
    .prepare(
      "SELECT * FROM ingested_files WHERE local_path = ? ORDER BY id ASC LIMIT 1"
    )
    .get(localPath) as IngestedFileRow | undefined;
  return toIngestedFile(row);
}

/**
 * Whether this Drive file has already been fetched.
 *
 * A file that is still being fetched does NOT count: a run that died
 * mid-transfer left the claim behind, and the file has to be fetched
 * again. A file that has arrived — copied into the inbox, or already
 * transcribed — does count, and is not fetched again.
 */
export function hasTakenInDriveId(driveId: string): boolean {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT 1 AS seen FROM ingested_files
       WHERE drive_id = ? AND status IN ('copied', 'ingested') LIMIT 1`
    )
    .get(driveId) as { seen: number } | undefined;
  return row !== undefined;
}

/**
 * Whether these bytes have already been transcribed.
 *
 * The authoritative check. A file whose bytes are already known is not
 * submitted again, whatever it is called and wherever it came from.
 */
export function hasIngestedSha256(sha256: string): boolean {
  const db = getDatabase();
  const row = db
    .prepare(
      "SELECT 1 AS seen FROM ingested_files WHERE sha256 = ? AND status = 'ingested' LIMIT 1"
    )
    .get(sha256) as { seen: number } | undefined;
  return row !== undefined;
}

/**
 * Claims a Drive file before it is fetched.
 *
 * The claim is written first so that two runs cannot both fetch the same
 * file, and so that a run which dies mid-transfer leaves a row saying
 * "transferring" — which the next run is free to retry — rather than
 * nothing at all, which would make the file look brand new every time.
 *
 * The conflict target carries the partial index's WHERE clause, because
 * that is how SQLite matches a conflict to a partial unique index.
 *
 * A row that has already been INGESTED is never downgraded. The claim
 * only ever moves a file forwards — from "fetching" to "fetched" — and
 * erasing the hash of a recording that has already been transcribed would
 * lose the record that says so.
 */
export function recordTransferring(file: {
  driveId: string;
  sourcePath: string;
  localPath: string;
  filename: string;
}): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO ingested_files
       (drive_id, source_path, local_path, filename, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'transferring', datetime('now'), datetime('now'))
     ON CONFLICT(drive_id) WHERE drive_id IS NOT NULL DO UPDATE SET
       source_path = excluded.source_path,
       local_path  = excluded.local_path,
       filename    = excluded.filename,
       status      = CASE
                       WHEN ingested_files.status = 'ingested' THEN 'ingested'
                       ELSE 'transferring'
                     END,
       sha256      = CASE
                       WHEN ingested_files.status = 'ingested' THEN ingested_files.sha256
                       ELSE NULL
                     END,
       ingested_at = CASE
                       WHEN ingested_files.status = 'ingested' THEN ingested_files.ingested_at
                       ELSE NULL
                     END,
       updated_at  = datetime('now')`
  ).run(file.driveId, file.sourcePath, file.localPath, file.filename);
}

/**
 * Records that a file has arrived in the inbox and is waiting to be
 * transcribed.
 */
export function markCopied(id: number, localPath: string, filename: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE ingested_files
     SET status = 'copied', local_path = ?, filename = ?, updated_at = datetime('now')
     WHERE id = ?`
  ).run(localPath, filename, id);
}

/**
 * Records that a file has been submitted for transcription, with the hash
 * of its bytes.
 *
 * From here on the file is known by its content: a second copy of the same
 * recording, under any name, is recognised by this hash.
 */
export function markIngested(id: number, sha256: string, localPath: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE ingested_files
     SET status = 'ingested', sha256 = ?, local_path = ?,
         ingested_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`
  ).run(sha256, localPath, id);
}

/**
 * Records a file that reached the inbox without a transport claim — a file
 * dropped there by hand, say.
 *
 * A file whose bytes are already recorded is not recorded again. The hash
 * is not unique — two Drive files can hold the same bytes, and both rows
 * are wanted as the proof that each was seen — but a hand-dropped copy of
 * known bytes adds nothing but rows.
 */
export function recordIngestedFile(file: {
  sha256: string;
  localPath: string;
  filename: string;
  sourcePath?: string | null;
}): void {
  const db = getDatabase();
  const known = db
    .prepare(
      "SELECT 1 AS seen FROM ingested_files WHERE sha256 = ? AND status = 'ingested' LIMIT 1"
    )
    .get(file.sha256);
  if (known) return;

  db.prepare(
    `INSERT INTO ingested_files
       (drive_id, sha256, source_path, local_path, filename, status, ingested_at, created_at, updated_at)
     VALUES (NULL, ?, ?, ?, ?, 'ingested', datetime('now'), datetime('now'), datetime('now'))`
  ).run(file.sha256, file.sourcePath ?? null, file.localPath, file.filename);
}

/**
 * Drops a claim on a Drive file whose transfer failed.
 *
 * Without this the file would look like it had been taken in and would
 * never be fetched again — the recording would be lost silently.
 */
export function forgetIngestedFile(driveId: string): void {
  const db = getDatabase();
  db.prepare("DELETE FROM ingested_files WHERE drive_id = ?").run(driveId);
}

/**
 * Drops a row by its id.
 *
 * Used when a file cannot be put back where it was found and the claim on
 * it must go, so that the transport fetches it again rather than the
 * recording being lost.
 */
export function deleteIngestedFile(id: number): void {
  const db = getDatabase();
  db.prepare("DELETE FROM ingested_files WHERE id = ?").run(id);
}
