# OpenOtter

> **Personal project:** This was built to solve a specific problem for the author. It works for that purpose. It has not been tested for general deployment and is not actively maintained — use it as inspiration or a starting point, not a supported tool.

> **100% AI-generated:** No code was written by hand. Every file was produced by [Claude Code](https://claude.ai/claude-code) via the [GSD workflow](https://github.com/open-gsd/gsd-core). The author is a non-programmer building personal tools with AI. PRs are welcome — if one arrives, Claude Code will review and merge it. Issues are unlikely to receive a response.

Otter.ai costs £20/month. This costs pennies. OpenOtter is a mobile-first web app that takes an audio file — from iPhone Voice Memos or any recorder — transcribes it with speaker diarization (who said what), and stores the result as a browsable, searchable transcript with an audio player. A finished transcript is emailed to you, so you can upload on your phone, pocket it, and read it later. The next version will push the transcript and an AI-generated summary directly into Notion.

## Features

- Upload MP3, WAV, or M4A files directly from iPhone (Safari-compatible file picker)
- Speaker diarization — transcript shows who said what, not just a wall of text
- Automatic speaker naming — AssemblyAI names the speakers of each transcript against a list you keep, and your own renames still win
- Transcript emails — a finished transcript arrives in your inbox, with the whole thing and a link back to the app
- Synchronized audio player — tap any line in the transcript to jump to that moment
- Recordings library with date, duration, and speaker count at a glance
- Dark mode, mobile-first layout, instant skeleton loading states
- Protected by Cloudflare Access — no login screen to build or maintain

## Tip

> **Tip:** Not sure where to start? Paste the link to this page into [Claude](https://claude.ai), [ChatGPT](https://chat.openai.com), or any AI assistant and ask it to walk you through the setup. These tools can read GitHub pages and guide you step by step.

## Quick setup

1. **Clone the repo** and install dependencies:
   ```bash
   git clone https://github.com/mirkanu/OpenOtter.git
   cd OpenOtter
   npm install
   ```

2. **Get API keys:**
   - [AssemblyAI](https://www.assemblyai.com/app) — free tier covers ~3 hours/month
   - [Resend](https://resend.com/api-keys) — 3,000 free emails/month

3. **Set the AssemblyAI key in the app**, not in a file: open `/settings` →
   **API keys** and paste it. It is encrypted in the database and never
   returned to the browser. See
   [Managing API keys in the browser](#managing-api-keys-in-the-browser).

   The only secret the environment needs is the encryption key for that
   database:
   ```
   OPENOTTER_SETTINGS_KEY=<base64 of 32 random bytes>
   ```
   Generate one with `openssl rand -base64 32`.

   To have transcripts emailed to you, also open `/settings` → **Email** and
   paste the Resend API key there, then enter the address to send to. See
   [Emailing yourself a transcript](#emailing-yourself-a-transcript).

   The environment also holds two non-secret values that the email feature
   uses: the sender address and a fallback recipient.

   ```
   OPENOTTER_RESEND_FROM=OpenOtter <noreply@yourdomain.com>
   NOTIFICATION_EMAIL=you@example.com
   ```

4. **Create upload and database directories:**
   ```bash
   mkdir -p /home/services/openotter/uploads /home/services/openotter/logs
   ```

5. **Run in development:**
   ```bash
   npm run dev
   ```

6. **Deploy to a server** — the app expects PM2 and a local filesystem. Copy `ecosystem.config.js`, update the paths to match your server, and run:
   ```bash
   npm run build
   pm2 start ecosystem.config.js
   ```

7. **Protect with Cloudflare Access** — set up a self-hosted application in the Cloudflare Zero Trust dashboard pointing at your domain. Allows your email address only. No auth code required.

## Managing API keys in the browser

`/settings` has an **API keys** section where the owner can set the
credentials the app uses — the AssemblyAI API key and the Resend API key, the
two credentials that can be obtained in a browser without touching a
terminal.

- The value is **encrypted at rest** (AES-256-GCM) in the SQLite database and
  is never sent back to the browser. The screen shows only whether a key is set
  plus a short non-reversible fingerprint, e.g. `set · f9b2b1f1`.
- The stored value is the **only** source of truth at runtime. Replacing it
  takes effect immediately — no PM2 restart.
- Only browser-obtainable credentials belong here. Machine-to-machine secrets
  (the cleanup cron's bearer secret) and credentials for features no code reads
  yet (AI summaries) are deliberately excluded.
- Each credential is presented in the section that owns it: the AssemblyAI key
  under **API keys**, the Resend key under **Email**.

The encryption key lives in the environment and never in the database:

```
OPENOTTER_SETTINGS_KEY=<base64 of 32 random bytes>
```

Without it, the settings screen says "Secret storage is not initialised" and
the app refuses to store a credential. Generate one with:

```bash
openssl rand -base64 32
```

Keep the same value in every environment that shares a database — losing it
makes stored credentials undecryptable (they can simply be entered again in
the browser).

## Emailing yourself a transcript

When a transcription finishes successfully, the app emails it to you. Open
`/settings` → **Email** and set two things:

- **Resend API key** — a credential, encrypted in the database exactly like
  the AssemblyAI key and never returned to the browser. Get it from
  [resend.com/api-keys](https://resend.com/api-keys).
- **Target email address** — a plain setting, validated as an email address.
  This is where the transcript goes.

The email carries the whole transcript, one passage per line, each labelled
with its speaker (your own speaker names are used when you have renamed them),
plus a link back to the recording in the app. A failed transcription sends
nothing.

Three environment values feed the feature:

| Variable | What it does |
|----------|--------------|
| `OPENOTTER_RESEND_FROM` | The sender address, e.g. `OpenOtter <noreply@yourdomain.com>`. The domain must be verified in Resend. Not configurable in the app. |
| `NOTIFICATION_EMAIL` | The fallback recipient, used when no target address is set in the app. A target address set in the app always wins. |
| `OPENOTTER_APP_URL` | The public address of the app, used for the link back to the recording. It is a plain server variable on purpose — a `NEXT_PUBLIC_` value is frozen into the bundle at build time, which would put the build machine's address into every email. |

A transcript is emailed exactly once, even when both the browser poll and the
nightly reconcile pass see the same completion. If a send fails, the reason is
recorded on the recording and the nightly cleanup job retries it within a
day — the transcript itself is never affected.

## Naming the speakers for you

By default a transcript's speakers are anonymous — `Speaker A`, `Speaker B` —
and you rename them by hand on each recording. The app can name them instead.

Open `/settings` → **Speaker names**, list the people who appear in your
recordings (one per line), and turn **Name speakers automatically** on. The
list is a plain setting, not a credential: it is stored unencrypted in the
database and is shown back to you in the form.

What happens then:

- When a transcript finishes, the app asks AssemblyAI to identify its speakers
  against your list. The transcript shows `Michel Martin` and `Peter DeCarlo`
  instead of `A` and `B`.
- A recording with **one** speaker is left alone. There is nothing to tell one
  voice from another, so no name is invented and nothing is charged.
- A speaker the service cannot match keeps their anonymous label. A name is
  never invented for someone you did not list.
- You can label people by their **role** instead of their name (`Host`,
  `Guest`) — the same list, a different kind of label.
- Your own renames always win. The automatic names are stored separately from
  the names you type, so re-running the naming never overwrites a correction
  you made.
- You can name a transcript that was **already** transcribed without
  uploading it again — open the recording and press **Name speakers**. Its
  audio is not read, and its text does not change. That is how the recordings
  that predate the feature get named.

Two things worth knowing:

- **It costs money.** Speaker Identification is an AssemblyAI add-on charged at
  **$0.02 per audio hour** at the default effort ($0.10 at medium). It is
  charged only on recordings with more than one speaker, and only while the
  feature is on and a list is configured. With the feature off, transcription
  costs exactly what it costs today.
- **It works from the conversation, not from voices.** The service infers who
  is speaking from what is said, so a person who is never mentioned aloud
  cannot be picked out, and two people who are never distinguished may be
  labelled arbitrarily. That is why your manual rename remains the correction.

Clearing the list turns the feature off and restores the anonymous labels.

## Roadmap

**v2 — Integrations (next):** Notion OAuth so the app can write to your workspace, and AI-generated summaries via Claude. Transcript emails (with the transcript itself) already work; v2 adds the summary and the Notion link to them. The full loop: upload on your phone → Notion page appears a few minutes later with a summary in your inbox.

**Long-term:** The Notion OAuth integration in v2 will be built behind a thin abstraction layer so it can be swapped out for [Nango](https://nango.dev/) — a managed OAuth platform that handles token refresh, provider quirks, and multi-user credential storage. Nango is overkill for a single-user personal tool, but designing v2 with a clean provider interface means adding it later (and with it, support for other services beyond Notion) is a small lift rather than a rewrite.

## Stack

| Layer | Technology |
|-------|-----------|
| Framework | Next.js 15 (App Router) + TypeScript |
| UI | Tailwind CSS + shadcn/ui |
| Transcription | AssemblyAI (speaker diarization built-in) |
| Database | SQLite via better-sqlite3 |
| Email | Resend |
| Hosting | Hetzner VPS + PM2 |
| Tunnel | Cloudflare Tunnel + Access |
