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

export const RESEND_KEY_MISSING_MESSAGE =
  "The Resend API key is not set. Add it in Settings → Email.";

export const RESEND_KEY_UNDECRYPTABLE_MESSAGE =
  "The stored Resend API key cannot be decrypted — the server's OPENOTTER_SETTINGS_KEY does not match the database. Restore the correct master key.";

export const SENDER_ADDRESS_MISSING_MESSAGE =
  "No sender address is configured. Set OPENOTTER_RESEND_FROM in the server environment.";

/**
 * The idempotency key for a recording's email. It is derived from the
 * recording id, so every attempt to email the same transcript carries the
 * same key and Resend returns the first result rather than sending a second
 * copy. Resend remembers a key for 24 hours, which covers the retry window.
 */
function idempotencyKeyFor(recordingId: string): string {
  return `openotter-transcript-${recordingId}`;
}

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

/**
 * The public address of the app, for the link back to a recording.
 *
 * It comes from the environment, which is the single place the app's own
 * address is configured. There is no hard-coded fallback: a link built from
 * a hostname baked into the source would quietly point somewhere else if the
 * domain ever changed. When the variable is missing, the email carries the
 * link without a host rather than a wrong one.
 *
 * The variable is `OPENOTTER_APP_URL`, and it is deliberately NOT a
 * `NEXT_PUBLIC_` one. Next.js replaces `process.env.NEXT_PUBLIC_X` with a
 * literal at BUILD time, so a value read that way belongs to the machine the
 * build ran on — not the machine that serves the app. The app is built on one
 * box and run on another, and a build-time value silently put the development
 * address in every production email. A plain server variable is read at RUN
 * time, from the environment of the process that sends the email.
 *
 * The `NEXT_PUBLIC_APP_URL` fallback is read by bracket access, which Next
 * does not rewrite, so it stays a runtime lookup too. It is there because
 * the variable is already set in the production environment; the server
 * variable is the one to configure.
 */
function appUrl(): string | null {
  const raw =
    process.env.OPENOTTER_APP_URL?.trim() ||
    process.env["NEXT_PUBLIC_APP_URL"]?.trim();
  return raw ? raw.replace(/\/+$/, "") : null;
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
  const url = appUrl();
  if (url) {
    lines.push(`Open it in OpenOtter: ${url}/recordings/${recording.id}`);
  }

  return lines.join("\n");
}

/**
 * Claims the recording for sending. Returns true when this caller won the
 * claim and must send; false when somebody else already owns it or the
 * transcript has already been emailed.
 *
 * The attempt marker is set by the same statement. It records that the app
 * observed this transcript as completed and took responsibility for
 * delivering it — which is what the nightly retry selects on, and what
 * separates a transcript this feature was asked to deliver from one that
 * predates it.
 */
function claimRecording(recordingId: string): boolean {
  const db = getDatabase();
  const result = db
    .prepare(
      `UPDATE recordings SET
         email_claimed_at = ?,
         email_attempted_at = COALESCE(email_attempted_at, ?)
       WHERE id = ?
         AND email_claimed_at IS NULL
         AND email_sent_at IS NULL`
    )
    .run(new Date().toISOString(), new Date().toISOString(), recordingId);
  return result.changes === 1;
}

/**
 * Records that the app has observed this transcript as completed, without
 * attempting a send.
 *
 * This is what makes the nightly retry's selection honest: a transcript the
 * app has seen carries the marker, and one that predates the feature does
 * not. It is called when the app observes a completed transcript but has
 * nothing to send — no address configured, for instance — so the transcript
 * is still delivered later if the situation is fixed.
 */
export function markEmailAttempted(recordingId: string): void {
  const db = getDatabase();
  db.prepare(
    `UPDATE recordings SET email_attempted_at = COALESCE(email_attempted_at, ?)
      WHERE id = ?`
  ).run(new Date().toISOString(), recordingId);
}

/**
 * Releases the claim so a later attempt can try again, and records why the
 * last attempt failed.
 *
 * The claim is released on EVERY failure, including an ambiguous one (a
 * timeout, a dropped connection) where the provider may have accepted the
 * message anyway. That is safe because the send carries an idempotency key
 * derived from the recording id: a retry returns the first result instead
 * of sending a second copy. Without that key, an ambiguous failure would
 * have to hold the claim, and the release would wait for the stale-claim
 * sweep an hour later.
 */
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
}

/**
 * Transcripts the app observed as completed, was asked to email, and never
 * managed to deliver.
 *
 * The `email_attempted_at IS NOT NULL` clause is what keeps the backlog out
 * of the inbox. A recording that was transcribed before this feature existed
 * was never observed by it, so it has no attempt marker and is never
 * selected — the exclusion is structural, not a matter of whether the
 * recording happens to fall inside the time window.
 *
 * The time window is measured from the attempt, not from the transcript, so
 * it bounds how long a failed delivery is retried rather than which
 * transcripts qualify.
 */
export const UNSENT_RETRY_SQL = `
  SELECT id
  FROM recordings
  WHERE status = 'completed'
    AND email_sent_at IS NULL
    AND email_attempted_at IS NOT NULL
    AND datetime(email_attempted_at) >= datetime('now', '-1 day')
  ORDER BY email_attempted_at ASC
  LIMIT 50
`;

/**
 * How many transcripts are waiting to be retried, ignoring the limit above.
 *
 * The retry pass is bounded so one bad afternoon cannot turn into an
 * unbounded mailing. The count is reported so an overflow is visible rather
 * than silent: when it is larger than the number the pass actually
 * attempted, some deliveries are waiting for the next run.
 */
export const UNSENT_RETRY_COUNT_SQL = `
  SELECT count(*) AS n
  FROM recordings
  WHERE status = 'completed'
    AND email_sent_at IS NULL
    AND email_attempted_at IS NOT NULL
    AND datetime(email_attempted_at) >= datetime('now', '-1 day')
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
  /** How many were eligible, including any beyond the per-run limit. */
  pending: number;
}> {
  const db = getDatabase();
  db.prepare(RELEASE_STALE_CLAIMS_SQL).run();
  const rows = db.prepare(UNSENT_RETRY_SQL).all() as Array<{ id: string }>;
  const pending = (
    db.prepare(UNSENT_RETRY_COUNT_SQL).get() as { n: number }
  ).n;

  let sent = 0;
  let failed = 0;
  let skipped = 0;

  for (const row of rows) {
    const result = await sendTranscriptEmail(row.id);
    if (result.sent) sent++;
    else if (result.skipped) skipped++;
    else failed++;
  }

  return { sent, failed, skipped, pending };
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
    // There is nowhere to send it. The attempt is still recorded, so the
    // nightly pass delivers this transcript if an address is set later.
    markEmailAttempted(recordingId);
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
        throw new Error(RESEND_KEY_UNDECRYPTABLE_MESSAGE);
      }
      throw new Error(RESEND_KEY_MISSING_MESSAGE);
    }

    const from = process.env.OPENOTTER_RESEND_FROM?.trim();
    if (!from) {
      throw new Error(SENDER_ADDRESS_MISSING_MESSAGE);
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
          // Resend rejects requests without a User-Agent.
          "User-Agent": "OpenOtter",
          // The idempotency key makes a retry safe even when the previous
          // attempt's outcome is unknown. Resend remembers a key for 24
          // hours and returns the FIRST result for it rather than sending
          // a second copy — so a timeout that actually reached Resend
          // cannot become a duplicate when the send is tried again.
          "Idempotency-Key": idempotencyKeyFor(recordingId),
        },
        body: JSON.stringify({ from, to: [to], subject, text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
    } catch (e) {
      // A network error or a timeout: the provider may have accepted the
      // message anyway. The idempotency key makes a retry safe, so the
      // claim is released and the send can be attempted again.
      throw new Error(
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
      throw new Error(
        `Resend rejected the send (HTTP ${response.status})${
          providerMessage ? `: ${providerMessage}` : ""
        }`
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
