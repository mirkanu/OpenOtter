/**
 * Client-side file validation utilities
 * These functions must be separate from server-side storage utilities
 * because they run in the browser.
 */

import { SUPPORTED_AUDIO_EXTENSIONS } from './audio-formats';

/**
 * Validate audio file MIME type only (size is checked separately in AudioUploader)
 * @param file - File object from file input
 * @returns true if file is a valid audio format
 */
export function isValidAudioFile(file: File): boolean {
  const validTypes = [
    'audio/mpeg',     // MP3
    'audio/wav',      // WAV
    'audio/mp4',      // M4A/MP4
    'audio/x-m4a',    // M4A alternative
    'audio/mp3',      // MP3 alternative
    'audio/aac',      // AAC audio (common in m4a)
    'audio/x-m4p',    // Protected M4A (unlikely for voice memos)
    'video/mp4',      // Some iOS m4a files are misidentified as video/mp4
  ];

  // The extension list is the SHARED one (src/lib/audio-formats.ts), so the
  // browser's file picker and the server's ingest scan agree on what counts
  // as audio. A format the browser accepts but the ingest rejects would be
  // a format the owner believes works and does not.
  const hasValidExtension = SUPPORTED_AUDIO_EXTENSIONS.some(ext =>
    file.name.toLowerCase().endsWith(ext)
  );

  return file.size > 0 && (validTypes.includes(file.type) || hasValidExtension);
}
