import { getDatabase } from "./database";
import { getRecordingById } from "./recording-store";
import { getSecret } from "./secrets";
import { getNotificationEmail } from "./settings";
import type { RecordingMetadata } from "./types";

/**
 * Delivery of a finished transcript to the owner by email.
 *
 * One module owns the whole thing: resolving the address, building the body,
 * calling the provider, and recording the outcome on the recording row. Both
 * completion paths (the client poll and the nightly reconcile) call
 * `sendTranscriptEmail`, so they cannot drift apart.
 *
 * The Resend credential comes from the credential store
 * (`src/lib/secrets.ts`), never from the environment. The sender address
 * comes from OPENOTTER_RESEND_FROM, which is a public identity rather than a
 * secret, and stays in the environment.
 */

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const SEND_TIMEOUT_MS = 10_000;
const DEFAULT_APP_URL = "https://otter.gsdlabs.dev";

export const RESEND_KEY_MISSING_MESSAGE =
  "The Resend API key is not set. Add it in Settings → Email.";

export const SENDER_ADDRESS_MISSING_MESSAGE =
  "No sender address is configured. Set OPENOTTER_RESEND_FROM in the server environment.";

/**
 * The address a transcript email goes to: the stored value when the owner has
 * set one, otherwise NOTIFICATION_EMAIL from the environment, otherwise
 * nothing — in which case no email is sent at all.
 */
export function resolveNotificationEmail(): string | null {
  const stored = getNotificationEmail();
  if (stored) return stored;

  const fromEnv = process.env.NOTIFICATION_EMAIL?.trim();
  return fromEnv ? fromEnv : null;
}

function appUrl(): string {
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim();
  return raw ? raw.replace(/\/+$/, "") : DEFAULT_APP_URL;
}

/**
 * The plain-text body: a header line, every passage labelled with its
 * speaker, and a link back to the recording.
 *
 * `transcriptText` is the flat transcript from AssemblyAI. The recordings
 * table stores the utterances rather than the flat text, so this is what the
 * body falls back to for a transcript that carries no speaker passages.
 */
export function buildTranscriptEmailBody(
  recording: RecordingMetadata,
  transcriptText?: string
): string {
  const lines: string[] = [];

  const recordedAt = recording.recorded_at ?? recording.created_at;
  lines.push(`Transcript: ${recording.filename}`);
  lines.push(`Recorded: ${recordedAt}`);
  lines.push("");

  const names = recording.speaker_names ?? {};
  const utterances = recording.utterances ?? [];

  if (utterances.length > 0) {
    for (const utterance of utterances) {
      const label = names[utterance.speaker] ?? utterance.speaker;
      lines.push(`${label}: ${utterance.text}`);
    }
  } else if (transcriptText) {
    lines.push(transcriptText);
  } else {
    lines.push("(No speaker passages were recorded for this transcript.)");
  }

  lines.push("");
  lines.push(`Open it in OpenOtter: ${appUrl()}/recordings/${recording.id}`);

  return lines.join("\n");
}

/**
 * Claims the recording for sending. Returns true when this caller won the
 * claim and must send; false when somebody else already owns it or the
 * transcript has already been emailed.
 */
function claimRecording(recordingId: string): boolean {
  const db = getDatabase();
  const result = db
    .prepare(
      `UPDATE recordings SET email_claimed_at = datetime('now')
        WHERE id = ?
          AND email_claimed_at IS NULL
          AND email_sent_at IS NULL`
    )
    .run(recordingId);
  return result.changes === 1;
}

function releaseClaim(recordingId: string, error: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE recordings
        SET email_claimed_at = NULL, email_error = ?
      WHERE id = ?`
  ).run(error, recordingId);
}

function markSent(recordingId: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE recordings
        SET email_sent_at = datetime('now'), email_error = NULL
      WHERE id = ?`
  ).run(recordingId);
}

export interface SendResult {
  /** True when the provider accepted the message. */
  sent: boolean;
  /** True when there was nothing to send (no address, or already emailed). */
  skipped: boolean;
  /** The reason, when the send did not happen or did not succeed. */
  error?: string;
}

/**
 * Transcripts that finished recently and were never emailed. The window
 * bounds the pass: a transcript that predates the feature (or an old
 * failure) is dropped rather than mailed weeks later.
 */
export const UNSENT_RETRY_SQL = `
  SELECT id
  FROM recordings
  WHERE status = 'completed'
    AND email_sent_at IS NULL
    AND transcribed_at IS NOT NULL
    AND datetime(transcribed_at) >= datetime('now', '-1 day')
  ORDER BY transcribed_at ASC
  LIMIT 50
`;

/**
 * Releases claims left behind by a process that died mid-send. A claim
 * blocks the send, so a stale one would strand a transcript forever; an
 * hour is far longer than any send takes.
 */
export const RELEASE_STALE_CLAIMS_SQL = `
  UPDATE recordings
  SET email_claimed_at = NULL
  WHERE email_sent_at IS NULL
    AND email_claimed_at IS NOT NULL
    AND email_claimed_at < datetime('now', '-1 hour')
`;

/**
 * Attempts a send for every transcript that finished in the last day and
 * was never emailed. Returns how many were sent and how many failed.
 */
export async function retryUnsentTranscripts(): Promise<{
  sent: number;
  failed: number;
  skipped: number;
}> {
  const db = getDatabase();
  db.prepare(RELEASE_STALE_CLAIMS_SQL).run();
  const rows = db.prepare(UNSENT_RETRY_SQL).all() as Array<{ id: string }>;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    const result = await sendTranscriptEmail(row.id);
    if (result.sent) sent++;
    else if (result.skipped) skipped++;
    else failed++;
  }

  return { sent, failed, skipped };
}

/**
 * Sends the transcript of one recording to the configured address.
 *
 * The recording is claimed before the send and marked as sent after it, so a
 * transcript observed by more than one path is still emailed exactly once. A
 * failure releases the claim, records the reason, and never throws: the
 * transcript stands either way.
 */
export async function sendTranscriptEmail(
  recordingId: string,
  transcriptText?: string
): Promise<SendResult> {
  const recording = getRecordingById(recordingId);
  if (!recording) {
    return { sent: false, skipped: true, error: "Recording not found" };
  }
  if (recording.status !== "completed") {
    // Only successful transcriptions are emailed.
    return { sent: false, skipped: true };
  }
  if (recording.email_sent_at) {
    return { sent: false, skipped: true };
  }

  const to = resolveNotificationEmail();
  if (!to) {
    return { sent: false, skipped: true, error: "No target email address is set" };
  }

  if (!claimRecording(recordingId)) {
    // Another caller owns this send, or it has already gone out.
    return { sent: false, skipped: true };
  }

  try {
    const apiKey = getSecret("resend_api_key");
    if (!apiKey) {
      throw new Error(RESEND_KEY_MISSING_MESSAGE);
    }

    const from = process.env.OPENOTTER_RESEND_FROM?.trim();
    if (!from) {
      throw new Error(SENDER_ADDRESS_MISSING_MESSAGE);
    }

    const subject = `OpenOtter transcript: ${recording.filename}`;
    const text = buildTranscriptEmailBody(recording, transcriptText);

    const response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(
        `Resend rejected the send (HTTP ${response.status})${body ? `: ${body.slice(0, 200)}` : ""}`
      );
    }

    markSent(recordingId);
    return { sent: true, skipped: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    releaseClaim(recordingId, message);
    return { sent: false, skipped: false, error: message };
  }
}
