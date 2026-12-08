import { execFile } from "child_process";
import { promisify } from "util";
import { mkdir, rename, unlink } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import {
  DRIVE_REMOTE,
  RCLONE_BIN,
  rcloneEnv,
} from "./drive-config";
import { INGEST_INBOX_DIR } from "./upload-paths";
import { isSupportedAudioFilename } from "./audio-formats";
import {
  findByDriveId,
  forgetIngestedFile,
  hasTakenInDriveId,
  markCopied,
  recordTransferring,
} from "./ingested-files";

const execFileAsync = promisify(execFile);

/**
 * The Google Drive transport.
 *
 * It moves files out of the owner's Drive and into the app's watched
 * inbox, and it does nothing else: it does not know what a recording is,
 * it does not know about transcription, and it never writes anything into
 * the Drive it reads. The ingest decides what to transcribe; this decides
 * what to fetch.
 *
 * The transfer is `rclone`, driven by the app rather than by a cron of its
 * own, for three reasons:
 *
 *   - The app can list the folder first and fetch only what is new. A
 *     plain `rclone copy` would re-download the whole folder on every run,
 *     because the ingest moves each file out of the inbox once it has
 *     been transcribed, so there is nothing left in the inbox to compare
 *     against.
 *
 *   - The remote is defined entirely by environment variables, so the
 *     credential never lands in an rclone configuration file, in the
 *     database, or in the settings screen.
 *
 *   - Paths are passed as argv, never through a shell, so a recording
 *     called "Interview (final) & notes.m4a" is fetched correctly.
 */

/** One file in the owner's Drive folder. */
export interface DriveEntry {
  /** The Google file id — stable for the life of the file. */
  driveId: string;
  /** The path within the remote, relative to the remote's root. */
  remotePath: string;
  /** The file's name as the owner sees it in Drive. */
  name: string;
  size: number;
  mimeType: string;
  /** The file's modification time in Drive, as an ISO string. */
  modTime: string | null;
}

/** Why a Drive operation failed. */
export class DriveAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriveAuthError";
  }
}

const RCLONE_TIMEOUT_MS = 180_000;

/**
 * Runs rclone with the given arguments.
 *
 * The arguments are passed as argv and the environment is the app's own,
 * with RCLONE_CONFIG pointed at /dev/null. That last part is what keeps
 * the credential out of every file on disk: rclone writes a refreshed
 * token back to its configuration file after each refresh, and a null
 * device is a configuration it keeps in memory.
 */
async function runRclone(args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(RCLONE_BIN, args, {
      env: rcloneEnv(),
      timeout: RCLONE_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch (error: any) {
    const stderr = String(error?.stderr ?? "");
    const message = String(error?.message ?? "");
    const detail = `${stderr}\n${message}`;

    // A failed authentication is worth telling apart from every other
    // failure: a revoked refresh token looks like a sync that found
    // nothing, and the owner would never know their recordings had
    // stopped arriving.
    if (
      /invalid authentication credentials|invalid_grant|unauthorized|invalid credentials|\b401\b|\b403\b/i.test(
        detail
      )
    ) {
      throw new DriveAuthError(
        `Google Drive refused the credential: ${detail.trim().slice(0, 400)}`
      );
    }
    throw new Error(`rclone ${args[0]} failed: ${detail.trim().slice(0, 400)}`);
  }
}

/**
 * Lists the files in the pinned Drive folder.
 *
 * Only files: the folder itself is not a candidate, and a subfolder is
 * not either — the recording app writes its recordings and their
 * metadata sidecar side by side in one folder.
 */
export async function listDriveFiles(): Promise<DriveEntry[]> {
  const stdout = await runRclone(["lsjson", DRIVE_REMOTE, "--files-only"]);

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("rclone lsjson did not return JSON");
  }
  if (!Array.isArray(parsed)) {
    throw new Error("rclone lsjson did not return a list");
  }

  const entries: DriveEntry[] = [];
  for (const item of parsed as any[]) {
    if (!item || typeof item !== "object") continue;
    const driveId = typeof item.ID === "string" ? item.ID : "";
    const remotePath = typeof item.Path === "string" ? item.Path : "";
    if (!driveId || !remotePath) continue;

    entries.push({
      driveId,
      remotePath,
      name: typeof item.Name === "string" ? item.Name : path.posix.basename(remotePath),
      size: typeof item.Size === "number" ? item.Size : 0,
      mimeType: typeof item.MimeType === "string" ? item.MimeType : "",
      modTime:
        typeof item.ModTime === "string" && item.ModTime.length > 0
          ? item.ModTime
          : null,
    });
  }
  return entries;
}

/**
 * The name a fetched file gets in the inbox.
 *
 * The Drive id is part of it because two files in one Drive folder can
 * share a name — Drive allows it — and the second one would overwrite the
 * first. The original name is kept intact after the id, so the inbox is
 * still readable, and the row in the database remembers what the file was
 * actually called.
 */
function inboxName(driveId: string, name: string): string {
  const base = path.posix.basename(name).replace(/^\.+/, "").slice(0, 120);
  return `${driveId}__${base || "recording"}`;
}

export interface DriveSyncResult {
  /** How many files the Drive folder holds. */
  listed: number;
  /** How many were not audio and were therefore left alone. */
  skippedNotAudio: number;
  /** How many had already been taken in. */
  skippedAlreadyTakenIn: number;
  /** How many were fetched into the inbox. */
  transferred: string[];
  /** The files that could not be fetched. */
  failed: Array<{ driveId: string; name: string; error: string }>;
}

/**
 * Fetches the new files from the Drive folder into the inbox.
 *
 * A file is fetched when it is audio, has not been taken in before, and
 * its bytes have not been ingested before — the last check is what stops
 * a re-export under a second name from being fetched on every run.
 *
 * The fetch goes to a hidden temporary name first and is renamed into
 * place afterwards. A fetch that is interrupted therefore leaves a hidden
 * file that the ingest ignores, rather than a truncated recording that
 * looks like a recording.
 */
export async function syncDriveToInbox(): Promise<DriveSyncResult> {
  const result: DriveSyncResult = {
    listed: 0,
    skippedNotAudio: 0,
    skippedAlreadyTakenIn: 0,
    transferred: [],
    failed: [],
  };

  const entries = await listDriveFiles();
  result.listed = entries.length;

  await mkdir(INGEST_INBOX_DIR, { recursive: true });

  for (const entry of entries) {
    // The metadata sidecar the recording app writes beside a recording is
    // not audio, so it is never even fetched.
    if (!isSupportedAudioFilename(entry.name)) {
      result.skippedNotAudio++;
      continue;
    }

    if (hasTakenInDriveId(entry.driveId)) {
      result.skippedAlreadyTakenIn++;
      continue;
    }

    const finalName = inboxName(entry.driveId, entry.name);
    const finalPath = path.join(INGEST_INBOX_DIR, finalName);
    const tempPath = path.join(INGEST_INBOX_DIR, `.partial-${randomUUID()}`);

    // The claim is written before the fetch so that a run which dies
    // mid-transfer leaves a record saying "in flight" — which the next
    // run retries — rather than nothing at all, which would make the file
    // look new again on every run.
    recordTransferring({
      driveId: entry.driveId,
      sourcePath: `${DRIVE_REMOTE}${entry.remotePath}`,
      localPath: finalPath,
      filename: entry.name,
    });

    try {
      await runRclone([
        "copyto",
        `${DRIVE_REMOTE}${entry.remotePath}`,
        tempPath,
        "--drive-acknowledge-abuse",
      ]);
      await rename(tempPath, finalPath);
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      // The claim is dropped so the file is fetched again next time.
      forgetIngestedFile(entry.driveId);
      const message = error instanceof Error ? error.message : String(error);
      result.failed.push({ driveId: entry.driveId, name: entry.name, error: message });
      continue;
    }

    const row = findByDriveId(entry.driveId);
    if (row) {
      markCopied(row.id, finalPath, entry.name);
    }
    result.transferred.push(entry.name);
  }

  return result;
}

/**
 * Removes a half-fetched file left in the inbox by an interrupted run.
 *
 * The ingest ignores hidden files, so this is housekeeping rather than
 * correctness — but the host's disk is 88% full, and a truncated
 * recording is worth reclaiming.
 */
export async function clearPartialFiles(): Promise<number> {
  if (!existsSync(INGEST_INBOX_DIR)) return 0;
  const { readdir } = await import("fs/promises");
  let removed = 0;
  for (const name of await readdir(INGEST_INBOX_DIR)) {
    if (!name.startsWith(".partial-")) continue;
    await unlink(path.join(INGEST_INBOX_DIR, name)).catch(() => {});
    removed++;
  }
  return removed;
}
