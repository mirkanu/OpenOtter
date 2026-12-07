import { getDatabase } from "./database";
import { getRecordingById } from "./recording-store";
import { getSecret, hasSecret } from "./secrets";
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

export const RESEND_KEY_UNDECRYPTABLE_MESSAGE =
  "The stored Resend API key cannot be decrypted — the server's OPENOTTER_SETTINGS_KEY does not match the database. Restore the correct master key.";

export const SENDER_ADDRESS_MISSING_MESSAGE =
  "No sender address is configured. Set OPENOTTER_RESEND_FROM in the server environment.";

/**
 * A failure the provider definitely rejected — a bad credential, a missing
 * sender, a 4xx. Retrying will fail the same way, and no message went out.
 */
class DefiniteSendError extends Error {}

/**
 * Extracts a short, safe summary of a provider error body. The raw body is
 * not stored: it can echo the recipient address back, and the summary ends
 * up in the database and in the app's own readings of it.
 */
async function summariseProviderError(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw) return "";

  try {
    const parsed = JSON.parse(raw) as { message?: unknown; name?: unknown };
    const message = typeof parsed.message === "string" ? parsed.message : "";
    const name = typeof parsed.name === "string" ? parsed.name : "";
    const summary = [name, message].filter(Boolean).join(": ");
    return summary.slice(0, 200);
  } catch {
    // Not JSON — a bare string. Keep only a short prefix.
    return raw.slice(0, 120);
  }
}

/**
 * A failure where the message may or may not have gone out — a timeout, a
 * dropped connection. Retrying could send a second copy.
 */
class AmbiguousSendError extends Error {}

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
 * The body is built entirely from the stored recording, so the first send
 * and a nightly retry produce the same email. `transcript_text` is the flat
 * AssemblyAI text, which is what a transcript with no speaker passages falls
 * back to.
 */
export function buildTranscriptEmailBody(recording: RecordingMetadata): string {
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
  } else if (recording.transcript_text) {
    lines.push(recording.transcript_text);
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
      `UPDATE recordings SET email_claimed_at = ?
        WHERE id = ?
          AND email_claimed_at IS NULL
          AND email_sent_at IS NULL`
    )
    .run(new Date().toISOString(), recordingId);
  return result.changes === 1;
}

/**
 * Releases the claim so a later attempt can try again, and records why the
 * last attempt failed.
 *
 * Only a DEFINITE failure releases the claim — a rejection from the provider,
 * or a missing credential or sender. Those will fail the same way on the
 * next attempt, so retrying immediately is pointless but harmless.
 *
 * An AMBIGUOUS failure (a timeout, a dropped connection) keeps the claim:
 * the provider may have accepted the message and the response was lost, so
 * releasing immediately would risk a second email. The claim is released
 * later by RELEASE_STALE_CLAIMS_SQL, which is the retry.
 */
function releaseClaim(
  recordingId: string,
  error: string,
  definite: boolean
): void {
  const db = getDatabase();
  if (definite) {
    db.prepare(
      `UPDATE recordings
          SET email_claimed_at = NULL, email_error = ?
        WHERE id = ?`
    ).run(error, recordingId);
    return;
  }
  db.prepare(
    `UPDATE recordings
        SET email_error = ?
      WHERE id = ?`
  ).run(error, recordingId);
}

function markSent(recordingId: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE recordings
        SET email_sent_at = ?, email_error = NULL
      WHERE id = ?`
  ).run(new Date().toISOString(), recordingId);
}

export interface SendResult {
  /** True when the provider accepted the message. */
  sent: boolean;
  /** True when there was nothing to send (no address, or already emailed). */
  skipped: boolean;
  /** The reason, when the send did not happen or did not succeed. */
  error?: string;
  /**
   * True when the failure was definite — the provider rejected the message,
   * or a credential or the sender address was missing. A definite failure
   * releases the claim so the send can be attempted again straight away.
   */
  definite?: boolean;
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
    AND datetime(email_claimed_at) < datetime('now', '-1 hour')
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
export async function sendTranscriptEmail(recordingId: string): Promise<SendResult> {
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
      // A row that will not decrypt means the master key is wrong, not that
      // the owner forgot to set a key. Say which — telling the owner to
      // re-enter a key that is already stored would change nothing.
      if (hasSecret("resend_api_key")) {
        throw new DefiniteSendError(RESEND_KEY_UNDECRYPTABLE_MESSAGE);
      }
      throw new DefiniteSendError(RESEND_KEY_MISSING_MESSAGE);
    }

    const from = process.env.OPENOTTER_RESEND_FROM?.trim();
    if (!from) {
      throw new DefiniteSendError(SENDER_ADDRESS_MISSING_MESSAGE);
    }

    const subject = `OpenOtter transcript: ${recording.filename}`;
    const text = buildTranscriptEmailBody(recording);

    let response: Response;
    let providerMessage = "";
    try {
      response = await fetch(RESEND_ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (e) {
      // A network error or a timeout: the provider may have accepted the
      // message anyway. This failure is ambiguous, so the claim is kept.
      throw new AmbiguousSendError(
        e instanceof Error ? e.message : "The send did not complete"
      );
    }

    if (!response.ok) {
      // The provider's body is summarised rather than stored verbatim: it
      // can echo the addresses back, and this string is written to the
      // database and read by the app. The status code carries the meaning
      // (401 = bad key, 422 = rejected content); the message is a short
      // extra.
      providerMessage = await summariseProviderError(response);
    }

    if (!response.ok) {
      throw new DefiniteSendError(
        `Resend rejected the send (HTTP ${response.status})${
          providerMessage ? `: ${providerMessage}` : ""
        }`
      );
    }

    markSent(recordingId);
    return { sent: true, skipped: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    const definite = error instanceof DefiniteSendError;
    releaseClaim(recordingId, message, definite);
    return { sent: false, skipped: false, error: message, definite };
  }
}
