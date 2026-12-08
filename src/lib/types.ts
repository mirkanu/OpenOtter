/**
 * Transcript types for AssemblyAI responses
 * Source: AssemblyAI SDK documentation
 */

export interface TranscriptUtterance {
  speaker: string;
  text: string;
  start: number;  // milliseconds
  end: number;    // milliseconds
  confidence: number;
}

export interface TranscriptResult {
  id: string;
  status: 'queued' | 'processing' | 'completed' | 'error';
  text?: string;
  utterances?: TranscriptUtterance[];
  error?: string;
  audio_duration?: number;
  confidence?: number;
}

export interface TranscriptionJob {
  jobId: string;
  filepath: string;
  status: 'queued' | 'processing' | 'completed' | 'error';
  createdAt: Date;
}

export interface UploadRequest {
  filename: string;
  contentType: string;
}

export interface UploadResponse {
  filepath: string;
  filename: string;
  fileCreatedAt?: string;
  recordedAt?: string | null;
}

export interface TranscribeRequest {
  filepath: string;
  filename: string;
  fileCreatedAt?: string;
  recordedAt?: string | null;
}

export interface TranscribeResponse {
  jobId: string;
  status: string;
}

export interface RecordingMetadata {
  id: string;
  filename: string;
  filepath: string; // local filesystem path
  status: 'queued' | 'processing' | 'completed' | 'error';
  audio_duration?: number;
  confidence?: number;
  speaker_count?: number;
  utterances?: TranscriptUtterance[];
  created_at: string; // SQLite datetime string (TEXT column)
  updated_at: string; // SQLite datetime string (TEXT column)
  file_created_at?: string;  // ISO string from file.lastModified (sent by client at upload time)
  recorded_at?: string;      // ISO string from audio file metadata (music-metadata); null if not embedded
  transcribed_at?: string;   // ISO string set when AssemblyAI transcription status becomes 'completed'
  speaker_names?: Record<string, string>;  // original speaker label -> custom display name
  // Automatically assigned speaker names (added by auto-speaker-identification).
  // Kept apart from speaker_names so an automatic assignment can never
  // overwrite a name the owner typed by hand.
  auto_speaker_names?: Record<string, string>;
  // The AssemblyAI transcript id this recording's transcript came from. It is
  // what lets an already-transcribed recording be named without being
  // transcribed again.
  assemblyai_transcript_id?: string;
  transcript_text?: string;    // the flat AssemblyAI transcript text (added by auto-send-transcript-emails)
  // Transcript email delivery state (added by auto-send-transcript-emails)
  email_sent_at?: string | null;    // ISO/SQLite datetime — set once the email went out
  email_claimed_at?: string | null; // set while a send is in flight
  // NOTE: email_error is deliberately NOT part of RecordingMetadata. It is an
  // internal diagnostic (why the last send failed) and never leaves the
  // server; only the two timestamps above are read back by the app.
  // Retention state (added by retention plan)
  pinned?: number;             // 0 | 1 (SQLite INTEGER)
  pinned_until?: string | null;
  delete_after?: string | null;
  kept_at?: string | null;
  audio_expired?: number;      // 0 | 1; 1 means the audio file has been unlinked
                                // by /api/cron/cleanup and the row keeps only
                                // the transcript (utterances, speakers, dates,
                                // confidence) for permanent reference.
}

import { z } from 'zod';

export const TranscriptUtteranceSchema = z.object({
  speaker: z.string(),
  text: z.string(),
  start: z.number(),
  end: z.number(),
  confidence: z.number().min(0).max(1),
});

export const TranscriptResultSchema = z.object({
  id: z.string(),
  status: z.enum(['queued', 'processing', 'completed', 'error']),
  text: z.string().optional(),
  utterances: z.array(TranscriptUtteranceSchema).optional(),
  error: z.string().optional(),
  audio_duration: z.number().optional(),
  confidence: z.number().optional(),
});
