# Proposal

## Why

The owner records a voice memo, closes the browser, and comes back later — but
the finished transcript is only in the app and in Notion. Nothing reaches the
inbox, so the memo has to be retrieved deliberately. The app already has a
Resend key and a sender address in the environment, and a settings screen where
the owner manages credentials; the missing piece is a place to say *where* the
finished transcript should arrive, and the send itself.

## What Changes

- **`/settings` gains an "Email" section** with two fields: the **Resend API
  key** (a stored credential, encrypted at rest, shown only as a fingerprint)
  and the **target email address** (a plain setting, validated as an email
  address).
- **The Resend key joins the credential store.** It is added to the hard-coded
  list of eligible credentials in `src/lib/secrets.ts`, so it is encrypted with
  AES-256-GCM exactly like the AssemblyAI key, never returned to the browser,
  and usable without a process restart. The credentials list gains a section
  attribute, so the Resend key renders under "Email" rather than under
  "API keys".
- **The target email address is a setting**, stored in the existing `settings`
  key/value table under `notification_email` and validated on the way in. When
  no address is stored, the app falls back to the `NOTIFICATION_EMAIL`
  environment value; when an address is stored, the stored value wins.
- **A completed transcript is emailed automatically.** When a transcription
  finishes successfully, the app sends one email to the target address
  containing the full transcript text with speaker labels and a link back to
  the recording in the app.
- **Only successful transcriptions are emailed.** A failed transcription sends
  nothing.
- **Delivery is recorded on the recording.** A new `email_sent_at` column marks
  a recording whose email went out, so a transcript is never emailed twice —
  the client-poll path and the nightly reconcile path can both observe the same
  completion.
- **A failed send does not fail the transcript.** The error is recorded, the
  transcript stands, and the nightly cleanup pass retries a send that failed
  for a transcript completed in the last 24 hours.
- **AssemblyAI spend is unchanged.** No AssemblyAI call is added or removed.
  Resend's free tier (3,000 emails/month) covers one email per transcript for
  a single user.

## Capabilities

### New Capabilities

- `transcript-email`: Automatically emailing a completed transcript to the
  configured target address — what triggers the send, what the email contains,
  when it is sent exactly once, and what happens when sending fails.

### Modified Capabilities

- `api-credentials`: The eligible-credential list now contains the Resend
  sending key (it is read by code now, so the previous rule that excluded
  providers no code read no longer applies to it), and the stored value of
  every eligible credential — not only the AssemblyAI key — is the source of
  truth at runtime, with no environment fallback.

## Impact

- **Code:** new `src/lib/email.ts` (the send, the Resend client, the body);
  `src/lib/secrets.ts` gains `resend_api_key` and a section attribute per
  credential; new `notification_email` handling in the settings layer;
  `src/lib/recording-store.ts` gains `email_sent_at` / `email_error` accessors;
  `src/lib/database.ts` gains the two columns in its idempotent migration
  block; the completion paths (`/api/transcribe/[jobId]` and the reconcile
  pass in `/api/cron/cleanup`) call the send.
- **API:** `GET /api/settings` gains `notification_email` and the Resend key's
  masked state; `PUT /api/settings` accepts `notification_email`;
  `PUT /api/settings/secret` accepts `resend_api_key` like any other eligible
  credential.
- **Dependencies:** none. The send is a single HTTPS request to the Resend
  API, so no new package is added.
- **Deployment:** the production Resend key must be seeded into the credential
  store once through the app's own API, and the target address entered in the
  browser — the same rollout the AssemblyAI key already took.
- **Operational:** the sender address stays the existing `OPENOTTER_RESEND_FROM`
  environment value; it is not a settings field.
