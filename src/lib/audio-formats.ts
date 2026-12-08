/**
 * The audio formats the app accepts.
 *
 * One list, used by both sides: the browser's file picker (src/lib/
 * validation.ts) and the server's ingest scan (src/lib/ingest.ts). The two
 * have to agree — a format the browser accepts but the ingest rejects would
 * be a format the owner believes works and does not.
 *
 * This module is safe to import from client code: it has no server-only
 * dependencies.
 */

/** The extensions the app treats as audio, lowercase, with the dot. */
export const SUPPORTED_AUDIO_EXTENSIONS = [
  ".m4a",
  ".mp3",
  ".wav",
  ".aac",
  ".mp4",
] as const;

/**
 * Whether a file name carries one of the supported audio extensions.
 *
 * By extension, not by content: the ingest scan must be able to decide
 * without opening every file in a folder, and the recording app's Drive
 * export writes its metadata sidecar beside the recording — that sidecar is
 * rejected here, which is what the format filter is for.
 */
export function isSupportedAudioFilename(filename: string): boolean {
  const name = filename.toLowerCase();
  return SUPPORTED_AUDIO_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/** The extension of a file name, lowercase and with the dot ("" if none). */
export function audioExtension(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return "";
  return filename.slice(dot).toLowerCase();
}
