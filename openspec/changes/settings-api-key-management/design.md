# Design

## Context

See `proposal.md` — Why. The relevant current state:

- `src/lib/assemblyai.ts` reads `process.env.ASSEMBLYAI_API_KEY` and caches a
  client singleton for the process lifetime.
- `src/app/settings/page.tsx` (server component) + `src/components/SettingsForm.tsx`
  (client) + `src/app/api/settings/route.ts` already exist and already use the
  `settings` key/value table (`default_retention_days`) with `zod` validation on
  the route boundary.
- `src/lib/database.ts` holds the SQLite singleton and runs idempotent
  migrations on first open; the `settings` table is created there.
- The environment on the VPS is the shared estate env file loaded by
  `ecosystem.config.js`; `ecosystem.config.js` itself must stay secret-free.
- Nothing in the codebase reads the Resend or Anthropic keys.

## Goals / Non-Goals

**Goals:**

- One place, in the browser, to set the AssemblyAI credential.
- Ciphertext at rest, with the encryption key outside the database.
- A stored credential takes effect on the next request, with no restart.
- A clear, honest failure when a credential is missing, instead of an obscure
  upstream 401.

**Non-Goals:**

- A general-purpose secret manager. The set of eligible credentials is a small,
  explicit list in code, not user-extensible.
- Any change to the upload or transcription path, and any change to AssemblyAI
  spend. In particular, no "test key" button — the only honest test is a
  transcription submission, which bills per audio hour.
- Notion OAuth, email and summary credentials (see `proposal.md`).
- Multi-user permissions, key rotation workflow, audit log.

## Decisions

### Eligible credentials are a hard-coded list in code

A single module owns the vocabulary of credentials the app may store, e.g.
`{ name: "assemblyai_api_key", label: "AssemblyAI API key" }`. The API route
validates the requested name against that list.

**Alternative:** store arbitrary key/value pairs in the existing `settings`
table. Rejected — it makes every secret in the app a potential key/value pair
with no per-key rules, and it mixes plaintext retention settings with
ciphertext secrets in one table.

### Encryption: AES-256-GCM with a key from the environment

`OPENOTTER_SETTINGS_KEY` holds a 32-byte key, base64-encoded. Secrets are
encrypted with AES-256-GCM; each stored value gets a fresh random 12-byte IV
and its own auth tag, and the ciphertext, IV and tag are stored as base64
strings.

**Alternatives considered:**

- *Plaintext in the DB.* The DB is gitignored and lives only on the VPS, so the
  exposure is small — but the DB file is also snapshotted for local development,
  and a plaintext key there is a plaintext key on a developer machine. Encryption
  costs one `node:crypto` call and removes the class of problem.
- *An extra dependency (e.g. `libsodium-wrappers`).* Rejected — Node's
  `crypto` module covers authenticated encryption; a new dependency is not
  justified.
- *Deriving the key from something already on the host.* Rejected — a key
  derived from a guessable or shared value is not a key.

The key is validated strictly: it must decode to exactly 32 bytes **and**
re-encode to the same string. Node's base64 decoder silently drops characters
outside the alphabet, so a typo'd key can otherwise decode to 32 bytes that are
not the intended key — and the failure would then look like "the credential is
not set" rather than "the master key is wrong".

### The master key is not the AssemblyAI key

The master key never appears in the GUI, never enters the database, and never
travels over the network. It is added to the shared estate env on the VPS
(`/home/services/.env.production`) and to Doppler for local development, the
same path as every other credential. `ecosystem.config.js` needs no change: it
already spreads the shared env into the process.

If the master key is missing, secret storage is disabled: the settings screen
shows a "secret storage is not initialised" notice, the secret write endpoints
return an error, and transcription fails with a message that says the AssemblyAI
credential is not set — never with a raw crypto error.

Losing the master key makes stored secrets undecryptable. Recovery is trivial
for this credential set: the owner re-enters the key in the browser.

### New `secrets` table, separate from `settings`

```sql
CREATE TABLE IF NOT EXISTS secrets (
  name        TEXT PRIMARY KEY,
  ciphertext  TEXT NOT NULL,
  iv          TEXT NOT NULL,
  auth_tag    TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
```

Added to the idempotent migration block in `src/lib/database.ts`, so it is
created on first open with no separate migration step. `fingerprint` is the
first 8 hex characters of the SHA-256 of the plaintext; it is what the UI shows
(`set · 3f9a2c1d`), so the screen can tell the owner *which* value is stored
without disclosing any part of it.

**Alternative:** reuse the `settings` table with an `encrypted` prefix on the
key name. Rejected — a separate table keeps the plaintext settings table's
shape untouched and makes "what is a secret" structural rather than a naming
convention.

### Secret storage lives in `src/lib/secrets.ts`

One module exposes the whole capability to the rest of the app:

- `isSecretStorageReady()` — master key present and valid.
- `listSecretState()` — for each eligible credential: `{ name, label, description,
  isSet, fingerprint, updatedAt }`.
- `getSecret(name)` — decrypts and returns the plaintext, or `null`.
- `setSecret(name, value)` — encrypts and upserts.
- `deleteSecret(name)` — removes the row.

All of it is synchronous, because `better-sqlite3` is. Encryption is
`node:crypto` and is synchronous too, so no `await` appears anywhere in this
module — consistent with the rest of the data layer.

### The AssemblyAI client reads the store, not the environment

`getAssemblyAIClient()` reads the key via `getSecret("assemblyai_api_key")` and
throws a clear error if it is absent. The cached client is keyed by a hash of
the key it was built with, so a replaced key produces a new client on the next
call and the old one is dropped — no restart, and no window where a stale key is
used.

`process.env.ASSEMBLYAI_API_KEY` is no longer read anywhere. This is the
breaking part of the change and is called out in `proposal.md`.

### HTTP surface

- `GET /api/settings` — keeps returning `default_retention_days` and gains a
  `secrets` array of masked state objects. No secret value is ever included.
- `PUT /api/settings/secret` — body `{ name, value }`, validated with `zod`
  (`name` must be an eligible credential; `value` a non-empty string within a
  sane length). Returns the new masked state.
- `DELETE /api/settings/secret?name=<name>` — removes the credential. Returns
  the new masked state.

`GET` and `DELETE` are safe, idempotent reads/removals. The settings screen is
single-user and sits behind Cloudflare Access, so no additional authorization
layer is added.

### UI

The "API keys" section is added to `SettingsForm`, below the retention field
and above the storage stats. Each credential row shows a label, its state
(`not set` / `set · fingerprint`), and either a password-type input with a
Save button, or a Clear button when a value is already stored. The input is
empty when a value is stored, so a stored secret is never rendered into the
page. Save and Clear both confirm, and both show a toast on success or failure.

The component keeps the existing pattern: the server component shell reads the
state and passes it down as props; the client component calls the API.

## Risks / Trade-offs

- **[The app stops transcribing if the credential is not re-entered after
  deploy]** → The deploy task in `tasks.md` makes entering the key in the GUI
  part of the rollout, and the estate env keeps `ASSEMBLYAI_API_KEY` for the
  rollback window. The settings screen shows an explicit "not set" state, and
  the transcription error message names the missing setting instead of leaking
  an upstream error.
- **[The master key is lost]** → Stored ciphertext is undecryptable. Recovery
  is re-entering the AssemblyAI key in the browser, which is why the eligible
  set is limited to browser-obtainable credentials.
- **[The master key is wrong for an existing database]** → Decryption fails
  with an auth-tag error. The failure is reported as "the stored credential
  cannot be decrypted — restore the correct master key", which is deliberately
  different from "the credential is not set": telling the owner to re-enter
  the AssemblyAI key would not help, and the ciphertext is left untouched so
  the correct master key can be restored.
- **[The DB file is copied off the VPS]** → It now contains ciphertext rather
  than a plaintext key, which is an improvement over the status quo for the
  assembly key but does not protect the rest of the database contents.
- **[A key held in a database can still be exfiltrated by whoever has both the
  database and the master key]** → Both live on the same host today. The
  encryption buys protection against snapshots, backups and accidental commits;
  it is not a defence against a compromised host.
- **[AssemblyAI spend]** → Unchanged. No new AssemblyAI call is introduced, and
  no connectivity test is offered.

## Migration Plan

1. Add `OPENOTTER_SETTINGS_KEY` to the shared estate env on the VPS and to
   Doppler (`secret set OPENOTTER_SETTINGS_KEY`). It is a 32-byte random value,
   base64-encoded.
2. Deploy the app. The `secrets` table is created on first open; the settings
   screen shows the new section in the "not initialised" or "not set" state.
3. Open `/settings` in a browser and save the AssemblyAI API key. This is the
   only step that needs the owner.
4. Confirm a transcription succeeds with the stored key.
5. After a stable window, remove `ASSEMBLYAI_API_KEY` from the estate env. Until
   then it serves only as the rollback path.

**Rollback:** redeploy the previous version, which reads
`ASSEMBLYAI_API_KEY` from the environment. The `secrets` table is left in place;
nothing in the old code touches it, and no data is lost by rolling back.
