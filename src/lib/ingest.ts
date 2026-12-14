import { createHash } from "crypto";
import { createReadStream } from "fs";
import { copyFile, mkdir, readdir, rename, stat, unlink } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { parseFile } from "music-metadata";
import { submitTranscription } from "./assemblyai";
import { recordPendingJob } from "./pending-jobs";
import { getDatabase } from "./database";
import { INGEST_INBOX_DIR, UPLOAD_DIR } from "./upload-paths";
import { audioExtension, isSupportedAudioFilename } from "./audio-formats";
import {
  deleteIngestedFile,
  findByDriveId,
  findByLocalPath,
  markCopied,
  markIngested,
  recordIngestedFile,
} from "./ingested-files";
import {
  deleteInboxMetadata,
  readInboxMetadata,
} from "./inbox-metadata";

/**
 * The ingest: the app's side of the watched directory.
 *
 * A transport — today the Google Drive sync, tomorrow anything else —
 * drops files into the inbox. This scans the inbox and decides what to
 * transcribe. It does not know where the files came from, which is what
 * makes a second transport possible later without a second implementation.
 *
 * The rules it applies:
 *
 *   - Only audio is transcribed. The recording app writes a metadata file
 *     beside each recording, and a file that is not audio is skipped
 *     rather than failed: a failed transcription is noisy and costs a
 *     service call.
 *
 *   - The same bytes are transcribed once. The SHA-256 of the file is
 *     the authority: a recording exported twice, renamed in Drive, or
 *     present in the folder under a second name is one recording, one
 *     transcription and one email.
 *
 *   - A file is moved, not copied. The host's disk is 88% full, and a
 *     117 MB recording is worth having exactly one copy of.
 */

/** What one run of the ingest did. */
export interface IngestResult {
  /** How many files were in the inbox. */
  candidates: number;
  /** How many were skipped because they are not audio. */
  skippedNotAudio: number;
  /** How many were skipped because their bytes were already transcribed. */
  skippedDuplicate: number;
  /** How many were submitted for transcription. */
  submitted: number;
  /** The files that could not be ingested, and why. */
  errors: Array<{ file: string; error: string }>;
}

/**
 * The SHA-256 of a file's bytes.
 *
 * Streamed rather than read into memory: a recording can be hours long
 * and hundreds of megabytes, and this box has 3.8 GB of RAM.
 */
export async function sha256OfFile(filepath: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(filepath);
  return new Promise<string>((resolve, reject) => {
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Where a recording with these exact bytes already lives on this host.
 *
 * Three places are consulted, because a recording can be on its way to
 * AssemblyAI, on its way to a recordings row, or already in one:
 *
 *   - the ingest's own table, which holds everything it has transcribed;
 *   - the recordings table, which holds the content-addressed names the
 *     browser upload path writes — so a recording uploaded on the phone
 *     and then exported to Drive is not transcribed twice;
 *   - the pending jobs table, for a recording that is still in flight.
 *
 * The filename pattern is the content hash, which is why the lookup is a
 * pattern match rather than an equality: the same bytes can arrive with
 * different extensions, and the recording is one recording either way.
 *
 * Returns the path the bytes are at, or null if they have not been
 * transcribed before.
 */
export function findTranscribedPath(sha256: string): string | null {
  const db = getDatabase();
  const pattern = `%/${sha256}.%`;

  const ingested = db
    .prepare(
      "SELECT local_path FROM ingested_files WHERE sha256 = ? AND status = 'ingested' LIMIT 1"
    )
    .get(sha256) as { local_path: string | null } | undefined;
  if (ingested?.local_path) return ingested.local_path;

  const recording = db
    .prepare("SELECT filepath FROM recordings WHERE filepath LIKE ? LIMIT 1")
    .get(pattern) as { filepath: string } | undefined;
  if (recording) return recording.filepath;

  const pending = db
    .prepare("SELECT filepath FROM pending_jobs WHERE filepath LIKE ? LIMIT 1")
    .get(pattern) as { filepath: string } | undefined;
  return pending?.filepath ?? null;
}

/**
 * Whether a recording with these exact bytes has already been transcribed.
 */
export function hasBeenTranscribed(sha256: string): boolean {
  return findTranscribedPath(sha256) !== null;
}

/**
 * The Drive id encoded in an inbox file name, if there is one.
 *
 * The inbox file name is `<drive id>__<original name>`. Recovering the id
 * from the name means a file whose row was lost — a restored database, a
 * wiped table — is still recognised as a file the transport has already
 * seen, and is not fetched again on every run.
 *
 * A Google file id is an opaque string of letters and digits, with dashes
 * and underscores. rclone composes an id for a Drive *shortcut* out of the
 * shortcut's own id and the target's, separated by a comma — so a comma is
 * allowed here too.
 */
const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{6,}(,[A-Za-z0-9_-]{6,})?$/;

export function driveIdFromInboxName(name: string): string | null {
  const separator = name.indexOf("__");
  if (separator <= 0) return null;
  const id = name.slice(0, separator);
  if (!DRIVE_ID_PATTERN.test(id)) return null;
  return id;
}

/**
 * The name the owner gave the file, without the transport's prefix.
 *
 * The inbox name is `<drive id>__<original name>`; the recording is
 * listed under the original name, because that is what the owner called
 * it. A file dropped into the inbox by hand has no prefix, and its name
 * is its own.
 */
export function originalNameFromInboxName(name: string): string {
  const separator = name.indexOf("__");
  if (separator <= 0) return name;
  const id = name.slice(0, separator);
  if (!DRIVE_ID_PATTERN.test(id)) return name;
  return name.slice(separator + 2) || name;
}

/**
 * Moves a file, falling back to a copy when the two paths are on
 * different filesystems.
 */
async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error: any) {
    if (error?.code !== "EXDEV") throw error;
    await copyFile(from, to);
    await unlink(from).catch(() => {});
  }
}

/**
 * Scans the inbox and transcribes what is new.
 *
 * The result says what was processed and what was skipped, so the caller
 * can report it — a run that did nothing is not the same as a run that
 * found nothing.
 */
export async function scanInbox(): Promise<IngestResult> {
  const result: IngestResult = {
    candidates: 0,
    skippedNotAudio: 0,
    skippedDuplicate: 0,
    submitted: 0,
    errors: [],
  };

  if (!existsSync(INGEST_INBOX_DIR)) return result;

  let names: string[];
  try {
    names = await readdir(INGEST_INBOX_DIR);
  } catch (error) {
    console.warn(`[ingest] could not read ${INGEST_INBOX_DIR}:`, error);
    return result;
  }

  await mkdir(UPLOAD_DIR, { recursive: true });

  for (const name of names) {
    // Hidden files are working files: a partial transfer, a lock. They
    // are never candidates.
    if (name.startsWith(".")) continue;

    const source = path.join(INGEST_INBOX_DIR, name);
    let info;
    try {
      info = await stat(source);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;

    result.candidates++;

    if (!isSupportedAudioFilename(name)) {
      result.skippedNotAudio++;
      continue;
    }

    try {
      const outcome = await ingestFile(source, name);
      if (outcome === "submitted") result.submitted++;
      else if (outcome === "duplicate") result.skippedDuplicate++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push({ file: name, error: message });
      console.warn(`[ingest] ${name} failed:`, error);
    }
  }

  return result;
}

/**
 * Ingests one file from the inbox.
 *
 * Returns "submitted", "duplicate" or "not-audio" — the three outcomes
 * the caller reports.
 */
export async function ingestFile(
  source: string,
  name: string
): Promise<"submitted" | "duplicate" | "not-audio"> {
  if (!isSupportedAudioFilename(name)) return "not-audio";

  const sha256 = await sha256OfFile(source);

  // What the transport knows about this file that the audio does not say.
  // The phone transport leaves the recording time here, because the M4A the
  // recorder sends carries no usable date. The row is read before anything
  // is moved, and it is kept if the transcription could not be submitted, so
  // that the retry does not lose the date.
  const inboxMetadata = readInboxMetadata(name);

  // The authority: have these bytes been transcribed before?
  const existing = findTranscribedPath(sha256);
  if (existing) {
    // The bytes are already transcribed. The file in the inbox is a second
    // copy of a recording that exists, so it is removed — but the
    // transport's row is marked, so the transport does not fetch it again.
    //
    // The row records where the recording actually lives, not the inbox
    // path: the inbox copy is about to be deleted, and a row pointing at a
    // deleted file is a row that lies.
    const row = findByLocalPath(source) ?? rowForDriveId(name);
    if (row) {
      markIngested(row.id, sha256, existing);
    } else {
      recordIngestedFile({
        sha256,
        localPath: existing,
        filename: originalNameFromInboxName(name),
      });
    }
    await unlink(source).catch(() => {});
    // The file is gone; so is what the transport said about it.
    deleteInboxMetadata(name);
    return "duplicate";
  }

  // The content-addressed name. The extension is kept, so the audio is
  // served with the content type it actually has.
  const extension = audioExtension(name) || ".m4a";
  const destination = path.join(UPLOAD_DIR, `${sha256}${extension}`);

  // The row, found BEFORE the file moves: after the move the inbox path
  // is gone, and this is how the row is found.
  const row = findByLocalPath(source) ?? rowForDriveId(name);
  // The name the owner gave the file, not the transport's inbox name.
  const displayName = row?.filename ?? originalNameFromInboxName(name);

  // The file is moved into UPLOAD_DIR, where the recording will live and
  // where the retention cleanup knows to look.
  await moveFile(source, destination);

  // Submit the transcription.
  //
  // If this fails, the file goes BACK to the inbox. A failed submit must
  // not lose the recording: the transport's row already says the file has
  // been taken in, so the transport would not fetch it again, and a file
  // left in UPLOAD_DIR with no pending job is an orphan the retention
  // sweep would eventually delete. Back in the inbox, the next run tries
  // again.
  let jobId: string;
  try {
    jobId = await submitTranscription(destination);
  } catch (error) {
    const restored = await moveFile(destination, source).then(
      () => true,
      () => false
    );
    if (row) {
      if (restored) {
        // The file is back where the scan will find it. The row says the
        // file has arrived and is waiting to be transcribed.
        markCopied(row.id, source, displayName);
      } else {
        // The file could not go back. Drop the claim, so the transport
        // fetches it again from Drive rather than losing it.
        deleteIngestedFile(row.id);
      }
    }
    throw error;
  }

  // The date the recording was made.
  //
  // From the transport, when it knows: the phone transport reads the time
  // out of the file name the recorder sends, because the audio the recorder
  // sends carries no usable date of its own.
  //
  // Otherwise from the file's own metadata, when it carries one. Never
  // worth failing an ingest over.
  let recordedAt: string | null = inboxMetadata?.recorded_at ?? null;
  let fileCreatedAt: string | undefined = inboxMetadata?.recorded_at;
  if (!recordedAt) {
    try {
      const metadata = await parseFile(destination);
      recordedAt = metadata.common.date ?? null;
    } catch {
      recordedAt = null;
    }
  }

  recordPendingJob(jobId, displayName, destination, fileCreatedAt, recordedAt);

  // The recording is stored; what the transport said about the file has
  // done its work.
  deleteInboxMetadata(name);

  if (row) {
    markIngested(row.id, sha256, destination);
  } else {
    recordIngestedFile({ sha256, localPath: destination, filename: displayName });
  }

  console.log(
    `[ingest] submitted ${displayName} (sha256=${sha256.slice(0, 12)}…, job=${jobId})`
  );
  return "submitted";
}

/**
 * The transport's row for a file, found by the Drive id in its name.
 */
function rowForDriveId(name: string) {
  const driveId = driveIdFromInboxName(name);
  if (!driveId) return undefined;
  return findByDriveId(driveId);
}
