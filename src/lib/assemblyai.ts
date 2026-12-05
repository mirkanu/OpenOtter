import { AssemblyAI } from "assemblyai";
import { createHash } from "node:crypto";
import type { TranscriptResult } from './types';
import {
  SECRET_STORAGE_NOT_READY_MESSAGE,
  getSecret,
  hasSecret,
  isSecretStorageReady,
} from './secrets';

/**
 * AssemblyAI client for audio transcription.
 * NEVER import this in client-side code — the API key must be protected.
 *
 * The key comes from the credential store (src/lib/secrets.ts), not from the
 * environment: the owner sets it in Settings → API keys. The client is cached
 * against a hash of the key it was built with, so replacing the key in the
 * settings screen produces a fresh client on the next call — no restart.
 */
let cached: { client: AssemblyAI; keyHash: string } | null = null;

export const ASSEMBLYAI_KEY_MISSING_MESSAGE =
  "The AssemblyAI API key is not set. Add it in Settings → API keys.";

export const ASSEMBLYAI_KEY_UNDECRYPTABLE_MESSAGE =
  "The stored AssemblyAI API key cannot be decrypted — the server's OPENOTTER_SETTINGS_KEY does not match the database. Restore the correct master key.";

export function getAssemblyAIClient(): AssemblyAI {
  if (!isSecretStorageReady()) {
    throw new Error(SECRET_STORAGE_NOT_READY_MESSAGE);
  }

  const apiKey = getSecret("assemblyai_api_key");
  if (!apiKey) {
    // A row that will not decrypt means the master key is wrong, not that the
    // owner forgot to set a key. Say which, or the owner re-enters the key
    // and nothing changes.
    if (hasSecret("assemblyai_api_key")) {
      throw new Error(ASSEMBLYAI_KEY_UNDECRYPTABLE_MESSAGE);
    }
    throw new Error(ASSEMBLYAI_KEY_MISSING_MESSAGE);
  }

  const keyHash = createHash("sha256").update(apiKey, "utf8").digest("hex");
  if (!cached || cached.keyHash !== keyHash) {
    cached = { client: new AssemblyAI({ apiKey }), keyHash };
  }

  return cached.client;
}

/**
 * Submit audio file for transcription with speaker diarization.
 * @param filepath - Local path to audio file
 * @returns Transcript ID for status polling
 */
export async function submitTranscription(filepath: string): Promise<string> {
  const client = getAssemblyAIClient();

  const transcript = await client.transcripts.submit({
    audio: filepath,  // AssemblyAI accepts local file paths
    speaker_labels: true,
    speaker_options: {
      min_speakers_expected: 1,
      max_speakers_expected: 10,
    },
  });

  return transcript.id;
}

/**
 * Get transcription status and result.
 * @param transcriptId - AssemblyAI transcript ID
 * @returns Transcript result with utterances if completed
 */
export async function getTranscriptionResult(
  transcriptId: string
): Promise<TranscriptResult> {
  const client = getAssemblyAIClient();

  const transcript = await client.transcripts.get(transcriptId);

  // Map AssemblyAI status to our status type
  let status: 'queued' | 'processing' | 'completed' | 'error';

  const transcriptStatus = transcript.status as string;
  if (transcriptStatus === 'completed') {
    status = 'completed';
  } else if (transcriptStatus === 'error' || transcriptStatus === 'cancelled') {
    status = 'error';
  } else if (transcriptStatus === 'queued') {
    status = 'queued';
  } else {
    status = 'processing';
  }

  return {
    id: transcript.id,
    status,
    text: transcript.text ?? undefined,
    utterances: transcript.utterances?.map(u => ({
      speaker: u.speaker,
      text: u.text,
      start: u.start,
      end: u.end,
      confidence: u.confidence,
    })) ?? [],
    error: transcript.error ?? undefined,
    audio_duration: transcript.audio_duration ?? undefined,
    confidence: transcript.confidence ?? undefined,
  };
}
