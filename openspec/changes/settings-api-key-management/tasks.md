# Tasks

## 1. Secret storage foundation

- [x] 1.1 Add the `secrets` table to the idempotent migration block in `src/lib/database.ts` (columns `name`, `ciphertext`, `iv`, `auth_tag`, `fingerprint`, `updated_at`) and verify the table exists in a throwaway database file after `getDatabase()` runs.
- [x] 1.2 Create `src/lib/secrets.ts` with the eligible-credential list (`assemblyai_api_key` only) and the AES-256-GCM helpers using `node:crypto` (fresh 12-byte IV per value, base64 ciphertext/IV/tag, SHA-256 fingerprint prefix), and verify a round-trip encrypt→decrypt returns the original plaintext.
- [x] 1.3 Add `isSecretStorageReady()`, `listSecretState()`, `getSecret()`, `setSecret()` and `deleteSecret()` to `src/lib/secrets.ts`, reading `OPENOTTER_SETTINGS_KEY` (base64, 32 bytes) from the environment, and verify that a missing or malformed master key makes `isSecretStorageReady()` false and `getSecret()` return null instead of throwing a crypto error.
- [x] 1.4 Verify the stored database row contains no plaintext of the credential (grep the database file for the plaintext value returns nothing) and that the fingerprint column matches the first 8 hex characters of the SHA-256 of the plaintext.

## 2. API surface

- [x] 2.1 Extend `GET /api/settings` to include a `secrets` array of masked state (`name`, `label`, `isSet`, `fingerprint`, `updatedAt`) and verify the response contains no secret value.
- [x] 2.2 Add `PUT /api/settings/secret` with a `zod` body schema (`name` restricted to eligible credentials, `value` a non-empty string) that encrypts and upserts the value, and verify an invalid name or an empty value is rejected with a 400 and leaves the stored credential unchanged.
- [x] 2.3 Add `DELETE /api/settings/secret?name=<name>` that removes the stored credential, and verify the response reports the credential as not set.
- [x] 2.4 Make both write endpoints return a clear error when secret storage is not initialised (master key absent), and verify no row is written in that case.

## 3. Runtime consumption

- [x] 3.1 Change `src/lib/assemblyai.ts` to source the API key from the secret store instead of `process.env.ASSEMBLYAI_API_KEY`, and verify no reference to the environment variable remains in `src/`.
- [x] 3.2 Cache the AssemblyAI client against a hash of the key it was built with so a replaced key produces a new client on the next call, and verify that replacing the stored key changes the client without a process restart.
- [x] 3.3 Verify a transcription attempt with no stored credential fails with a message that names the unset AssemblyAI credential rather than surfacing a raw upstream error.

## 4. Settings UI

- [x] 4.1 Add the `secrets` masked state to the server-component shell in `src/app/settings/page.tsx` and pass it to `SettingsForm` as props, keeping the existing pattern of server reads plus client fetches.
- [x] 4.2 Add an "API keys" section to `src/components/SettingsForm.tsx`: one row per eligible credential showing `not set` or `set · fingerprint`, an empty password-type input for the value, a Save button, and a Clear button with confirmation when a value is stored.
- [x] 4.3 Verify the stored value is never returned to the browser: the settings API responses and the server-rendered page are checked for the value, and only the fingerprint is shown. The input clearing and the Save/Clear toasts are client-side behaviour that this verifier cannot observe — there is no browser in the verification loop — so they were checked by hand in a browser, not by the verifier.
- [x] 4.4 Verify the settings screen shows a "secret storage is not initialised" notice when `OPENOTTER_SETTINGS_KEY` is absent and that the save action is refused.

## 5. Verification, documentation and rollout

- [x] 5.1 Write `scripts/verify/verify-settings-api-key-management.sh` covering: the `secrets` table exists, a stored value is not present in plaintext in the database file (main file **and** the `-wal`/`-shm` sidecars — the database runs in WAL mode, so a grep of the main file alone proves nothing), the environment variable is no longer read for transcription, and the settings API never returns a secret value. The verifier also runs `scripts/verify/secrets-unit.mjs`, which loads the shipped TypeScript sources directly and covers the encrypt→decrypt round trip, the missing/malformed master key paths, and the behavioural proof that a replaced credential produces a new client in the same process.
- [x] 5.2 Run `npm run type-check` and the verifier, and verify both pass.
- [x] 5.3 Document the new setting in `README.md` (what the section is, that the key is encrypted, and that the master key lives in the estate env and Doppler), and verify the documented steps match the implemented behaviour. The README and `.env.local.example` must not tell the reader to put the AssemblyAI key in the environment — the code ignores it there.
- [x] 5.4 Add `OPENOTTER_SETTINGS_KEY` to the shared estate env on the VPS and to Doppler, and verify the app starts with secret storage ready — without committing the value to the repository.
- [x] 5.5 Fix `tailwind.config.ts`, which used `require()` in a file Next loads as ESM: no page rendered at all under Node 22+ until it was corrected, so both the verifier and the production build depend on it.

## Workflow follow-up

- Deployed to production on 2026-12-05 (PR #4, master `a89c895`): the build was made on the dev box and transferred to the VPS — no build on the production host. The previous build is kept at `/home/services/.next-backup-20261205-142417` on the VPS as the rollback artifact.
- The AssemblyAI credential was seeded into the production database from the value already in the shared estate env, through the app's own API, so production kept transcribing across the deploy. The owner can replace it in the browser at `/settings` whenever they like.
- After a stable window, remove `ASSEMBLYAI_API_KEY` from the shared estate env; keep it until then as the rollback path.
- Close GitHub issue #3 with a comment describing what changed and what was verified.
