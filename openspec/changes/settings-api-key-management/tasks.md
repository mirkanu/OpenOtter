# Tasks

## 1. Secret storage foundation

- [ ] 1.1 Add the `secrets` table to the idempotent migration block in `src/lib/database.ts` (columns `name`, `ciphertext`, `iv`, `auth_tag`, `fingerprint`, `updated_at`) and verify the table exists in a throwaway database file after `getDatabase()` runs.
- [ ] 1.2 Create `src/lib/secrets.ts` with the eligible-credential list (`assemblyai_api_key` only) and the AES-256-GCM helpers using `node:crypto` (fresh 12-byte IV per value, base64 ciphertext/IV/tag, SHA-256 fingerprint prefix), and verify a round-trip encrypt→decrypt returns the original plaintext.
- [ ] 1.3 Add `isSecretStorageReady()`, `listSecretState()`, `getSecret()`, `setSecret()` and `deleteSecret()` to `src/lib/secrets.ts`, reading `OPENOTTER_SETTINGS_KEY` (base64, 32 bytes) from the environment, and verify that a missing or malformed master key makes `isSecretStorageReady()` false and `getSecret()` return null instead of throwing a crypto error.
- [ ] 1.4 Verify the stored database row contains no plaintext of the credential (grep the database file for the plaintext value returns nothing) and that the fingerprint column matches the first 8 hex characters of the SHA-256 of the plaintext.

## 2. API surface

- [ ] 2.1 Extend `GET /api/settings` to include a `secrets` array of masked state (`name`, `label`, `isSet`, `fingerprint`, `updatedAt`) and verify the response contains no secret value.
- [ ] 2.2 Add `PUT /api/settings/secret` with a `zod` body schema (`name` restricted to eligible credentials, `value` a non-empty string) that encrypts and upserts the value, and verify an invalid name or an empty value is rejected with a 400 and leaves the stored credential unchanged.
- [ ] 2.3 Add `DELETE /api/settings/secret?name=<name>` that removes the stored credential, and verify the response reports the credential as not set.
- [ ] 2.4 Make both write endpoints return a clear error when secret storage is not initialised (master key absent), and verify no row is written in that case.

## 3. Runtime consumption

- [ ] 3.1 Change `src/lib/assemblyai.ts` to source the API key from the secret store instead of `process.env.ASSEMBLYAI_API_KEY`, and verify no reference to the environment variable remains in `src/`.
- [ ] 3.2 Cache the AssemblyAI client against a hash of the key it was built with so a replaced key produces a new client on the next call, and verify that replacing the stored key changes the client without a process restart.
- [ ] 3.3 Verify a transcription attempt with no stored credential fails with a message that names the unset AssemblyAI credential rather than surfacing a raw upstream error.

## 4. Settings UI

- [ ] 4.1 Add the `secrets` masked state to the server-component shell in `src/app/settings/page.tsx` and pass it to `SettingsForm` as props, keeping the existing pattern of server reads plus client fetches.
- [ ] 4.2 Add an "API keys" section to `src/components/SettingsForm.tsx`: one row per eligible credential showing `not set` or `set · fingerprint`, an empty password-type input for the value, a Save button, and a Clear button with confirmation when a value is stored.
- [ ] 4.3 Verify the stored value is never rendered into the page source after saving (the input stays empty and only the fingerprint is shown), and that Save and Clear each show a success or failure toast.
- [ ] 4.4 Verify the settings screen shows a "secret storage is not initialised" notice when `OPENOTTER_SETTINGS_KEY` is absent and that the save action is refused.

## 5. Verification, documentation and rollout

- [ ] 5.1 Write `scripts/verify/verify-settings-api-key-management.sh` covering: the `secrets` table exists, a stored value is not present in plaintext in the database file, the environment variable is no longer read for transcription, and the settings API never returns a secret value.
- [ ] 5.2 Run `npm run type-check` and the verifier, and verify both pass.
- [ ] 5.3 Document the new setting in `README.md` (what the section is, that the key is encrypted, and that the master key lives in the estate env and Doppler), and verify the documented steps match the implemented behaviour.
- [ ] 5.4 Add `OPENOTTER_SETTINGS_KEY` to the shared estate env on the VPS and to Doppler, and verify the app starts with secret storage ready — without committing the value to the repository.

## Workflow follow-up

- After the deploy, enter the AssemblyAI API key through `/settings` in a browser and confirm a transcription succeeds with the stored key.
- After a stable window, remove `ASSEMBLYAI_API_KEY` from the shared estate env; keep it until then as the rollback path.
- Close GitHub issue #3 with a comment describing what changed and what was verified.
