import path from "path";

export const CHUNK_TMP_DIR = "/tmp/openotter-chunks";
export const STATUS_DIR = "/tmp/openotter-status";
export const UPLOAD_DIR = process.env.UPLOAD_DIR || "/home/services/openotter/uploads";

/**
 * The watched inbox — the only ingest interface the app has.
 *
 * A transport (today: the Google Drive sync) drops files here; the app
 * scans this directory for audio that has not been transcribed yet. The
 * ingest code does not know where the files came from, which is what makes
 * a second transport possible later without a second implementation.
 *
 * Beside UPLOAD_DIR by default, and on the same filesystem, so the ingest
 * can move a file into UPLOAD_DIR with a rename rather than a copy: a
 * 117 MB recording is moved, not duplicated, and the host's disk (88% full)
 * never has to hold two copies of it.
 *
 * It is deliberately NOT inside UPLOAD_DIR: the nightly cleanup sweeps
 * UPLOAD_DIR for files no recording references, and a file waiting in the
 * inbox is not an orphan.
 */
export const INGEST_INBOX_DIR =
  process.env.INGEST_INBOX_DIR || path.join(path.dirname(UPLOAD_DIR), "inbox");
