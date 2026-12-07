# Tasks

## 1. Storage and settings

- [x] 1.1 Add `email_sent_at`, `email_claimed_at` and `email_error` to the idempotent migration block in `src/lib/database.ts`, and verify the three columns exist on `recordings` in a throwaway database after `getDatabase()` runs and that the migration is safe to run twice.
- [x] 1.2 Add `resend_api_key` to `ELIGIBLE_CREDENTIALS` in `src/lib/secrets.ts` with a new `section` attribute (`"api-keys"` for the AssemblyAI key, `"email"` for the Resend key), and verify `listSecretState()` reports both with the correct section and that `getSecret("resend_api_key")` round-trips through encryption.
- [x] 1.3 Read and write `notification_email` in the settings layer: `GET /api/settings` returns it and `PUT /api/settings` accepts it, validated with a `zod` email check, and verify an invalid or empty address is rejected with a 400 and leaves the stored value unchanged, and that a valid address is stored and returned.

## 2. The email module

- [x] 2.1 Create `src/lib/email.ts` with the address resolution (stored value first, then `NOTIFICATION_EMAIL` from the environment, then nothing), and verify that resolution returns the stored address when both exist, the environment address when only it exists, and null when neither does.
- [x] 2.2 Implement the body assembly in `src/lib/email.ts`: every utterance prefixed with its speaker label (the custom name from `speaker_names_json` when present, otherwise the raw label), a header line with filename and date, and a trailing link to `${OPENOTTER_APP_URL}/recordings/<id>` (read at run time, not a build-time-frozen `NEXT_PUBLIC_` value), and verify the assembled body contains every passage, each labelled, and the link — including the fallback to the plain transcript text when the transcript has no utterances.
- [x] 2.3 Implement the send in `src/lib/email.ts` as a single `POST https://api.resend.com/emails` with the bearer token from `getSecret("resend_api_key")`, a plain-text body, a 10-second timeout, a `User-Agent` (Resend rejects requests without one) and an `Idempotency-Key` derived from the recording id (so a retry cannot deliver a second copy), and verify that a missing credential and a non-2xx provider response both produce a recorded error instead of an unhandled throw, and that the headers are present.
- [x] 2.4 Implement the claim-then-send record in `src/lib/email.ts`: claim the recording with a conditional `UPDATE ... WHERE email_claimed_at IS NULL AND email_sent_at IS NULL` that also sets the attempt marker, send, then set `email_sent_at` on success or release the claim and write `email_error` on failure, and verify that two calls for the same recording produce exactly one send and one `email_sent_at`, that a failed send leaves `email_sent_at` null with the reason in `email_error`, and that two callers racing for the same recording produce one email.

## 3. Wiring the completion paths

- [x] 3.1 Call the send from `GET /api/transcribe/[jobId]` after `saveRecording()` returns for a completed transcript, guarded so a failure never turns into an error response and only when the transcript has just become available (the timestamp is filled once, and its update reports whether it was), and verify that a completed transcription sends one email, that an errored transcription sends none, and that re-observing a completed transcript sends nothing.
- [x] 3.2 Call the same send from `reconcilePendingJobs()` in `src/lib/pending-jobs.ts` for a recovered completion, on the same "just completed" condition, and verify the reconcile path sends an email for a job the client poll never saw.
- [x] 3.3 Verify that when both paths observe the same completion, only one email is sent — the claim-then-send marker prevents the second send — by exercising the poll path and then the reconcile path against the same recording.

## 4. Nightly retry

- [x] 4.1 Add a retry pass to `/api/cron/cleanup` that finds recordings with `status = 'completed'`, `email_sent_at IS NULL`, an attempt marker (`email_attempted_at`) and an attempt within the last 24 hours, and attempts a send for each, and verify a recent unsent transcript is retried while a transcript whose attempt is older than a day is not. The attempt marker is set the first time the app observes a transcript as completed, so the pass selects only what the system took responsibility for.
- [x] 4.2 Verify the retry pass cannot mail the recordings that pre-date this feature, by running the shipped query against a migrated copy of the database snapshot and confirming it selects none of them — including a recording backdated to today, which proves the exclusion is structural rather than a matter of the date.

## 5. Settings UI

- [x] 5.1 Add an "Email" section to `src/components/SettingsForm.tsx` that renders the credentials whose section is `"email"` — so the Resend key appears under Email and the AssemblyAI key stays under API keys — and verify each section shows only its own credentials.
- [x] 5.2 Add the target address field to the Email section, saving it through `PUT /api/settings`, and verify an invalid address shows an error and is not stored, and that the line naming the effective address updates without a page reload.
- [x] 5.3 Verify the Resend key value never reaches the browser: the settings API responses and the server-rendered page are checked for the value, and only the fingerprint is shown. The input clearing and the Save/Clear toasts are client-side behaviour that this verifier cannot observe — there is no browser in the verification loop — so they are checked by hand in a browser, not by the verifier.

## 6. Verification, documentation and rollout

- [x] 6.1 Write `scripts/verify/verify-auto-send-transcript-emails.sh` covering: the new columns exist; the Resend key is stored encrypted and its plaintext appears nowhere in the database file (main file **and** the `-wal`/`-shm` sidecars — the database runs in WAL mode, so a grep of the main file alone proves nothing); the settings API never returns a credential value; an invalid target address is rejected; and a completed transcript sends exactly one email while an errored one sends none — with the Resend API stubbed by a local HTTP server so no email is ever really sent.
- [x] 6.2 Run `npm run type-check` and the verifier, and verify both pass.
- [x] 6.3 Document the Email section in `README.md` (the two fields, that the key is encrypted and lives in the credential store, that the target address falls back to `NOTIFICATION_EMAIL`, and that the sender address comes from `OPENOTTER_RESEND_FROM`), and verify the documented steps match the implemented behaviour.
- [x] 6.4 Seed the production Resend key into the credential store through the app's own API (`PUT /api/settings/secret` with `name=resend_api_key`) using the value already in the shared estate env, set the target address in the browser, and verify a short memo produces exactly one email — without committing the key to the repository.

  Verified on production (2026-12-07): the key was seeded through the app's own API (the fingerprint is `c67b5b8c`; the value was never printed or written to a file), the target address was stored through `PUT /api/settings`, and two short public-domain speech clips were uploaded and transcribed live. Each produced exactly one email — one row per clip carries `email_sent_at`, `email_error` is null, and re-observing a completed job three times changed nothing. The 26 recordings that pre-date the feature carry no attempt marker and were never emailed, and the nightly cleanup pass reports `sent: 0, pending: 0` against them.

  The first clip's email carries a link to `localhost:3009`: the app URL was read from a `NEXT_PUBLIC_` variable, which Next.js freezes into the bundle at build time, so the build box's address went into the email. The link now comes from `OPENOTTER_APP_URL`, read at run time, and the second clip's email carries the production address.

## Workflow follow-up

- Deploy to production: the build is made on the dev box and transferred to the VPS — no build on the production host. The previous build is kept on the VPS as the rollback artifact.
- Close GitHub issue #7 with a comment describing what changed, what was verified, and what was deliberately left out.
