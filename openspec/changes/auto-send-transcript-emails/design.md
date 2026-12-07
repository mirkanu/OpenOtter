# Design

## Context

See `proposal.md` — Why. The current state that shapes this design:

- `src/lib/secrets.ts` owns a hard-coded list of eligible credentials
  (`ELIGIBLE_CREDENTIALS`), currently just `assemblyai_api_key`, and stores each
  one AES-256-GCM encrypted in the `secrets` table. `getSecret(name)` returns
  the plaintext at runtime; `listSecretState()` returns only the masked state.
- `src/app/settings/page.tsx` (server component) reads state and passes it to
  `src/components/SettingsForm.tsx` (client), which fetches `/api/settings` and
  `/api/settings/secret`. The API keys section is rendered by mapping over the
  `secrets` array it receives — there is no per-credential grouping today.
- The `settings` key/value table (`src/lib/database.ts` migrations) holds
  `default_retention_days`. `GET`/`PUT /api/settings` read and write it.
- A transcription completes in one of three places: the client poll
  `GET /api/transcribe/[jobId]`, the nightly reconcile pass
  (`reconcilePendingJobs()` in `src/lib/pending-jobs.ts`, run by
  `/api/cron/cleanup`), and `POST /api/recordings` (a direct save of a
  transcript result). All three call `saveRecording()` from
  `src/lib/recording-store.ts`, which is idempotent for a given filepath.
- `recordings` rows carry `transcribed_at`, `utterances_json`,
  `speaker_names_json` and `status`.
- The sender address is already fixed in the environment:
  `OPENOTTER_RESEND_FROM=OpenOtter <noreply@mail.gsdlabs.dev>` in
  `ecosystem.config.js`, and `NOTIFICATION_EMAIL` holds the current target
  address. `NEXT_PUBLIC_APP_URL` holds the public app URL.
- No email is sent anywhere in `src/` today, and the `resend` npm package is
  not a dependency.
- The app is single-user, single-process (pm2), and `better-sqlite3` calls are
  synchronous — no `await` on them.

## Goals / Non-Goals

**Goals:**

- One email per successful transcript, sent by the server without the owner
  doing anything.
- A target address and a Resend credential the owner can change from the
  browser, with the credential encrypted like every other one.
- Exactly-once delivery across the two completion paths, and a retry that does
  not need a code change.
- A send failure never damages the transcript.

**Non-Goals:**

- Notion delivery, attachments, HTML mail, digests, multiple recipients, or
  per-recording overrides. One address, one message, one transcript.
- Any change to the transcription path or to AssemblyAI spend.
- Storing the target address as a secret. It is the owner's own address and
  has to be displayed in the form for editing, so it is a plain setting.
- Making the sender address configurable. It stays the environment value.

## Decisions

### The Resend key becomes a second eligible credential, not a new mechanism

`resend_api_key` is added to `ELIGIBLE_CREDENTIALS` in `src/lib/secrets.ts`,
with a new `section` attribute on each credential (`"api-keys"` or `"email"`).
The settings form renders the credentials grouped by that attribute, so the
Resend key appears under the new Email section and the AssemblyAI key stays
under API keys.

**Alternative:** a bespoke `resend_api_key` column on `settings`, or a second
encryption code path. Rejected — the existing credential store already does
encryption, masking, replacement, clearing and the "no value leaves the
server" guarantee. A second mechanism would mean a second set of rules and a
second thing to get wrong.

**Alternative:** keep the Resend key in the environment. Rejected, and it is the
same decision the AssemblyAI key already took: the stored credential is the
source of truth and the environment is not a fallback. The production key is
seeded once through the app's own API at rollout (see Migration Plan).

### The target address is a plain setting, with the environment as a fallback

`notification_email` is a key in the existing `settings` table, validated with
`zod`'s email check on the way in. Resolution order at send time: the stored
value if present, otherwise `NOTIFICATION_EMAIL` from the environment.

**Alternative:** make the address a third eligible credential (encrypted). It
is not a credential — it is data the owner edits in a visible input — and
encrypting it would mean the settings screen could not show it back. The
fallback to `NOTIFICATION_EMAIL` is deliberate: that value already exists in
the production environment, so the feature works the moment the key is seeded,
without a second manual step.

**Alternative:** drop the environment fallback entirely. Rejected — it would
mean the feature is off until the owner also types the address, with no
difference in what the app does afterwards.

### The send lives in `src/lib/email.ts` and is called from every completion path

One module owns the whole thing: reading the credential, resolving the
address, building the body, calling the provider, and recording the outcome.
All three completion paths — `GET /api/transcribe/[jobId]`,
`reconcilePendingJobs()`, and `POST /api/recordings` — call the same entry
point after `saveRecording()` returns, so they cannot drift.

**Alternative:** send from inside `saveRecording()`. Rejected — the store is
synchronous and the send is not; a network call inside the data layer would
also make "save" mean "save and possibly wait on the internet".

**Alternative:** send from the client after the poll sees `completed`. Rejected
— the client is not there when the owner navigates away, and that is exactly
the case the email exists for.

### The claim-then-send order, with a failed send releasing the claim

The recording is claimed before the send, not after:

```
UPDATE recordings SET email_claimed_at = datetime('now')
 WHERE id = ? AND email_claimed_at IS NULL AND email_sent_at IS NULL
```

A change count of 1 means this caller owns the send. If the send then fails,
`email_error` records the reason and the claim is released — but only for a
**definite** failure. If it succeeds, `email_sent_at` is set and the claim
column stays as a record of the attempt.

**Alternative:** send first, mark afterwards. Rejected — a process death
between the two would re-send on the next observation, and a duplicate email
to the owner is worse than a delayed one. Claiming first means the worst case
is a missed email, which the nightly retry recovers.

**Alternative:** a separate `email_deliveries` table keyed by recording id.
Rejected — the state belongs to the recording, and two extra columns on a table
that already holds the transcript is simpler than a second table with its own
migration and joins.

### A definite failure releases the claim; an ambiguous one does not

A failure comes in two kinds, and they need different handling.

A **definite** failure is one where the message certainly did not go out: the
provider rejected it with a 4xx, the credential was missing, the sender
address was missing. Retrying will fail the same way, so the claim is
released and the next attempt can try again immediately.

An **ambiguous** failure is a timeout or a dropped connection. The provider
may have accepted the message and the response was lost on the way back.
Releasing the claim there would let the next attempt send a second copy — the
one way this design could produce a duplicate. So the claim is **kept**, and
it is released later by `RELEASE_STALE_CLAIMS_SQL`, which frees claims older
than an hour. That is the retry: an ambiguous failure is retried by the
nightly pass, not by the next poll.

**Alternative:** release the claim on every failure. Rejected — it makes a
duplicate email possible, and a duplicate is the one outcome the owner would
notice and dislike. The cost is that an ambiguous failure waits for the
nightly pass rather than being retried at once, which for a single-user app
is the better trade.

### The nightly cleanup pass retries recent unsent transcripts

`/api/cron/cleanup` gains a pass after the existing ones: find recordings with
`status = 'completed'`, `email_sent_at IS NULL` and `transcribed_at` within the
last 24 hours, and attempt a send for each. The window is what keeps the pass
bounded and stops it from mailing the recordings in the database snapshot that
were transcribed before this feature existed.

One consequence is deliberate and worth stating plainly: a recording that
finished within the last day *before* the first deploy is inside the window,
so it is emailed once by the first nightly pass. The production database held
one such recording at the time of writing. It is the owner's own transcript
going to the owner's own address, and the alternative — a special case that
excludes the oldest rows — would be a rule with no reason behind it.

**Alternative:** an in-process retry queue. Rejected — it dies with the pm2
restart and needs its own persistence. The cron pass already exists, already
runs daily, and already performs network work.

**Alternative:** retry inside the request path with backoff. Rejected — the
poll route is the user's waiting screen; a retry loop there would make the
transcript page slow for a feature the owner is not looking at.

### The provider is called over plain `fetch`, without a new dependency

The send is a single `POST https://api.resend.com/emails` with a bearer token:
`{ from, to, subject, text }`. `fetch` is enough.

**Alternative:** the `resend` npm package, which the project's stack research
recommended. Rejected for now — it would mean a dependency install on the
production host (the deploy path builds on the dev box and transfers the
artifact), for one endpoint, one body and one error code. The `text` field is
plain text, so there is no HTML-escaping surface either. If a second Resend
feature appears (attachments, batching), the package is a small later swap
behind `src/lib/email.ts`.

**Alternative:** HTML mail. Rejected — a plain-text body cannot carry markup
that has to be escaped, and a phone-sized plain-text email of a voice memo
transcript reads well.

### The body is the transcript, labelled by speaker, plus a link

The body is assembled from `utterances_json`, one passage per line, each
prefixed with the speaker label — the custom name from `speaker_names_json`
when the owner has set one, otherwise the raw AssemblyAI label. A header line
carries the filename and the recording date, and a trailing line carries the
link `${NEXT_PUBLIC_APP_URL}/recordings/<id>`. When the transcript has no
utterances, the flat transcript text is used instead.

The flat text is **stored** on the recording, in a new `transcript_text`
column, rather than passed into the send as an argument. The nightly retry
builds the body from the row alone — it has no access to the AssemblyAI
response — so a transcript with no passages would otherwise be retried with a
placeholder instead of its text. Storing it also means the first send and a
retry produce the same email.

**Alternative:** a link plus an excerpt. Rejected — the point of the email is
to have the transcript without opening the app.

### The send is awaited with a timeout, and never blocks the transcript

The completion paths await the send with a short timeout (10 seconds) and a
`try`/`catch` around it. The poll route's response waits for it, because a
fire-and-forget promise in a Next.js route handler can be cut short when the
request ends. A failure is swallowed into `email_error`.

**Alternative:** skip the send on the poll path and rely on the nightly pass.
Rejected — that delays every email by up to a day.

### The Resend credential is read at send time, not cached at boot

`getSecret("resend_api_key")` is called per send, so a key replaced in the
browser applies to the next email without a restart. It matches the AssemblyAI
pattern, except that the AssemblyAI client is cached against a hash of its key
because the SDK object is expensive to build — a plain `fetch` needs no cache.

### The recorded timestamp is filled once, never overwritten

`transcribed_at` records WHEN THE TRANSCRIPT WAS OBTAINED, and a recording can
be observed more than once: uploads are content-addressed by sha256, so
re-uploading the same memo yields the same filepath, and `saveRecording()`
then returns the EXISTING row rather than inserting a new one. Overwriting
the timestamp on every observation would make an old recording look freshly
transcribed — which matters here, because the retry window is measured from
this column, so a re-stamped old recording would be mailed by the nightly
pass.

So `updateTranscribedAt()` only fills a NULL value. The first observation
stamps it; later ones leave it alone.

**Alternative:** have `saveRecording()` report whether it inserted, and let
the caller decide. Rejected — it changes the shape of a function three
callers use, and the NULL guard expresses the rule more directly: a
transcript's timestamp is set once, when it first arrives.

### The provider's error body is summarised, not stored

A rejected send records why, in `email_error`. The provider's raw response
body is not stored: it can echo the recipient address back, and the string
ends up in the database. What is kept is the HTTP status code — which
carries the meaning (401 a bad key, 422 rejected content) — plus a short
summary of the provider's own message.

`email_error` is also kept out of the recordings API responses. It is an
internal diagnostic; only `email_sent_at` and `email_claimed_at` are read
back by the app.

## Risks / Trade-offs

- **[The production key is not seeded and every email silently fails]** → The
  rollout seeds it through the app's own API before the feature is considered
  live, and the send records the provider's error in `email_error` so the
  failure is visible rather than silent.
- **[The master key is wrong, so the stored Resend key cannot be decrypted]** →
  The send fails with a recorded reason and no email goes out; the same
  distinction the AssemblyAI client already draws between "not set" and "cannot
  be decrypted" is kept here.
- **[A duplicate email]** → Prevented by the claim-then-send order plus the
  `email_sent_at` marker, and by keeping the claim on an ambiguous failure.
  The only way to get one is a claim that is written and the process dies
  before the send, which yields a *missed* email, not a duplicate.
- **[A missed email]** → Recovered by the nightly retry within 24 hours of the
  transcript. Beyond that window the email is dropped rather than mailed late.
- **[A transcript from before the feature is mailed by the first nightly
  pass]** → Only one, only if it finished within the last day before the
  deploy, and only to the owner's own address. The alternative is a special
  case in the retry query with no reason behind it.
- **[The transcript email sends the owner's own content to a wrong address]** →
  The address is shown in the settings form next to the field it belongs to,
  and the stored value wins over the environment value, so an accidental
  environment change cannot redirect mail while a deliberate address is set.
- **[Resend rate limits]** → One email per transcript, a single user; the free
  tier's 3,000/month is orders of magnitude above the usage.
- **[A long transcript produces a very long email]** → Accepted. It is a
  transcript, not a digest; the whole point is to have it without opening the
  app.
- **[Sending waits up to 10 seconds on the poll route]** → The transcript page
  shows the result as soon as the row is saved; the send is behind it, and a
  timeout bounds the wait.

## Migration Plan

1. Add the `email_sent_at` / `email_claimed_at` / `email_error` columns to
   the idempotent migration block in `src/lib/database.ts` and the
   `notification_email` handling to the settings layer. Deploy.
2. Seed the production Resend key into the credential store through the app's
   own API (`PUT /api/settings/secret` with `name=resend_api_key`), using the
   value already in the shared estate env. Nothing is written to a file and
   nothing is committed.
3. Open `/settings`, confirm the Email section shows the Resend key as set and
   the target address, and set the target address.
4. Upload a short memo and confirm exactly one email arrives.
5. Rollback: redeploy the previous version. The new columns are left in place —
   nothing in the old code touches them — and the stored Resend credential
   becomes an unread entry in the credential list, which the previous version
   simply does not display.
