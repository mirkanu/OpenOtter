# Proposal

## Why

The AssemblyAI API key is the only credential the app cannot have rotated without
leaving the browser: today it lives in the VPS environment, so changing or
replacing it means an SSH session and a pm2 restart. The owner wants the key
managed from the app itself, at `/settings`, alongside the retention setting that
already lives there — and wants any key held there to be encrypted rather than
sitting in plaintext in the SQLite file.

## What Changes

- **`/settings` gains an "API keys" section.** It lists the app's
  browser-obtainable third-party credentials (today: the AssemblyAI API key),
  shows only whether a key is present plus a masked hint (e.g. `••••…abcd`), and
  offers Save and Clear. No stored secret is ever returned to the browser.
- **Stored keys are encrypted at rest.** A new `secrets` table in the existing
  SQLite database holds AES-256-GCM ciphertext; the encryption key comes from
  the `OPENOTTER_SETTINGS_KEY` environment variable and never enters the
  database or the UI. If that master key is missing, the settings screen says
  so and the app refuses to store or use secrets.
- **The stored value is the only source of truth for the AssemblyAI key.**
  `ASSEMBLYAI_API_KEY` from the environment is no longer read. This is a
  **BREAKING** change for a running deployment: after deploy, the key must be
  entered once in the GUI before transcription works.
- **The AssemblyAI client honours the new source.** The cached client singleton
  is rebuilt when the stored key changes, so a newly entered key takes effect
  without a pm2 restart.
- **Out of scope, deliberately:**
  - `CRON_SECRET` — a machine-to-machine bearer secret for the cleanup cron.
    It is not obtainable in a browser, so putting it in the GUI would give the
    owner a field they can only fill from a terminal.
  - Notion OAuth credentials (`NOTION_CLIENT_ID`, `NOTION_CLIENT_SECRET`,
    `NOTION_REDIRECT_URI`) — these *are* browser-obtainable (Notion's
    integrations page) and are the natural next entries, but they are a separate
    change.
  - Resend and Anthropic keys — no code reads them yet (email notifications and
    AI summaries are unimplemented), and the project's Anthropic key is dead.
- **AssemblyAI spend is unchanged.** Nothing in the upload or transcription path
  changes; no AssemblyAI call is added. The GUI deliberately offers no
  "test connection" button, because the only honest test is a transcription
  submission, which costs money per audio hour.

## Capabilities

### New Capabilities

- `api-credentials`: Managing the app's third-party API credentials from the
  settings screen — which credentials are eligible to be set there, how they are
  encrypted at rest, how their presence (never their value) is reported, and how
  the runtime consumes them.

### Modified Capabilities

None. The project has no archived specs yet, and no existing capability's
requirements change — the AssemblyAI credential's source moves from the
environment into the database, which is part of the new capability.

## Impact

- **Code:** new `src/lib/secrets.ts` (encrypt/decrypt/store/read); new
  `secrets` table in `src/lib/database.ts` migrations; `src/lib/assemblyai.ts`
  reads the stored key and rebuilds the client on change;
  `src/app/api/settings/route.ts` gains masked-read, upsert and clear
  endpoints; `src/components/SettingsForm.tsx` and `src/app/settings/page.tsx`
  gain the API-keys section.
- **API:** `GET /api/settings` gains a masked `secrets` block; new
  `PUT /api/settings/secret` and `DELETE /api/settings/secret` route handlers.
- **Deployment:** `OPENOTTER_SETTINGS_KEY` must exist in the shared estate env
  (`/home/services/.env.production`) on the VPS and in Doppler for local dev.
  `ecosystem.config.js` stays secret-free — it already inherits the shared env.
- **Operational:** the AssemblyAI key must be entered once through the GUI after
  the first deploy of this change.
