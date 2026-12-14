# OpenOtter

> **Personal project:** This was built to solve a specific problem for the author. It works for that purpose. It has not been tested for general deployment and is not actively maintained — use it as inspiration or a starting point, not a supported tool.

> **100% AI-generated:** No code was written by hand. Every file was produced by [Claude Code](https://claude.ai/claude-code) via the [GSD workflow](https://github.com/open-gsd/gsd-core). The author is a non-programmer building personal tools with AI. PRs are welcome — if one arrives, Claude Code will review and merge it. Issues are unlikely to receive a response.

Otter.ai costs £20/month. This costs pennies. OpenOtter is a mobile-first web app that takes an audio file — from iPhone Voice Memos or any recorder — transcribes it with speaker diarization (who said what), and stores the result as a browsable, searchable transcript with an audio player. A finished transcript is emailed to you, so you can upload on your phone, pocket it, and read it later. The next version will push the transcript and an AI-generated summary directly into Notion.

## Features

- Upload MP3, WAV, or M4A files directly from iPhone (Safari-compatible file picker)
- Drive ingest — put a recording in a Google Drive folder and it is transcribed and emailed without a browser, with no upload size limit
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

   **When you change the server's environment file, restart with
   `scripts/restart-with-fresh-env.sh` rather than `pm2 reload`.** The master
   key that decrypts the stored credentials is read from the environment file
   at start time, and `pm2 reload` reuses the environment PM2 already holds —
   so a reload can leave the app running without it. Every transcription then
   fails with "Secret storage is not initialised" while the site keeps
   answering 200, which looks like a working app with a broken upload. The
   script restarts from the ecosystem config, persists the environment with
   `pm2 save` so the next PM2 restart restores the same one, and then
   verifies the running process actually holds what it needs.

   It is an **environment** script, not a code deploy: ship a new version
   with `git pull && npm run build`, and then run the script so the new
   process is started from the ecosystem config rather than from the
   environment PM2 already holds.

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

## Recording without touching the browser

The app can pick up recordings on its own. Put the audio file in a Google
Drive folder, and the app finds it, transcribes it, and emails you the
transcript — no phone, no browser, no upload.

This matters for long recordings. The app's own public address goes through
Cloudflare, which rejects a request body over 100 MB. A four-hour recording
is about 117 MB, so it can never be uploaded through the app. The Drive route
never passes through the edge: the app fetches the file from Drive directly
onto the server, so its size does not matter.

### How it works

```
Google Drive folder  →  server inbox  →  transcription  →  transcript + email
```

1. Every few minutes a scheduler calls the ingest route on the server
   itself.
2. The route lists the Drive folder and copies anything new into a watched
   inbox directory on the server.
3. The inbox is scanned: audio files are transcribed, everything else is left
   alone.
4. When a transcript finishes, it is stored, listed and emailed — the same
   path an uploaded recording takes.

### Setting it up

**1. A Google Cloud project and a Drive API credential.** Create a project,
enable the Drive API, and create an OAuth client of type *Desktop app*. The
credential needs the `drive.readonly` scope — it can read your files and
cannot change anything in your Drive.

Set the consent screen to **In production** (or use a personal-mode
project). A refresh token issued to an app in *testing* mode expires after
seven days, and a recording that silently stops arriving is worse than one
that never arrives.

**2. The environment variables.** They go in the server's environment file
next to `CRON_SECRET` — never in the database, never in the settings screen,
and never in an rclone configuration file:

```
RCLONE_CONFIG_GDRIVE_TYPE=drive
RCLONE_CONFIG_GDRIVE_CLIENT_ID=<the client id>
RCLONE_CONFIG_GDRIVE_CLIENT_SECRET=<the client secret>
RCLONE_CONFIG_GDRIVE_TOKEN=<the refresh token, as JSON>
RCLONE_CONFIG_GDRIVE_SCOPE=drive.readonly
RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID=<the folder's id>
```

`RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID` pins the remote to one folder: the app
reads that folder and nothing else. The token is the one piece that has to
be produced by hand — rclone's own token command is the usual way:

```sh
rclone config
# name: gdrive, type: drive, scope: drive.readonly
# then: rclone config reconnect gdrive: --drive-root-folder-id <folder id>
```

Take the token rclone prints and put it in `RCLONE_CONFIG_GDRIVE_TOKEN`.

**3. The scheduler entry.** The ingest runs on a short interval — every five
minutes — so a recording finishes in minutes rather than at the next daily
cleanup. See [CRON_DOC.md](CRON_DOC.md) for the crontab entry.

**4. Check it.** On the production host:

```sh
bash scripts/check-drive-remote.sh
```

It answers whether the remote is defined by the environment alone, whether
the credential reads and is scoped to reading only, whether it is pinned to
one folder, and whether rclone wrote anything to disk while it worked. It
changes nothing.

### What it costs

Transcription costs exactly what it costs for an upload: AssemblyAI charges
per audio hour, and the Drive route buys no extra service calls. A file that
arrives twice is transcribed once.

### Things worth knowing

- **The credential never reaches the browser.** It lives in the server's
  environment. It is not in the settings screen, not in the database, and not
  in any API response.
- **The app cannot write to your Drive.** The scope is `drive.readonly`.
- **A file that is not audio is ignored.** The recording app writes a small
  metadata file beside each recording, and that file is skipped rather than
  failed.
- **The same recording is transcribed once**, however many times it arrives.
  The authority is the file's contents, not its name: export the same
  recording twice, under two different names, and it is still one
  transcription and one email.
- **Nothing is downloaded that has already been taken in.** Each run lists
  the folder first and fetches only what is new, so a folder of fifty
  recordings does not cost fifty downloads every five minutes.

## Pushing a recording from the phone

The Drive route above needs a folder and a browser-free export, but VRP's
WebDAV export is only reachable from the app's settings menu — a dozen taps
after every recording. VRP's **POST export** is a tap or two on the
recording itself: one request, the whole file, straight to the server.

So the server has a door for it. Point VRP at the upload endpoint and the
recording lands in the same inbox the Drive route fills. The rest is the
same: transcribed within minutes, listed under the name you gave it, and
emailed when it is done.

### How it works

```
Voice Recorder Pro  →  upload endpoint  →  server inbox  →  transcription  →  transcript + email
```

1. The phone pushes the recording as one multipart POST, with the file
   name, the title and the audio.
2. A small receiver checks the shared secret, writes the audio into the
   watched inbox and works out when the recording was made.
3. The ingest picks it up, exactly as it picks up a Drive file.

### Setting it up

**1. The shared secret.** It lives in the server's environment file beside
`CRON_SECRET` — never in the database, never in the settings screen, never
in a log:

```
VRP_UPLOAD_TOKEN=<32 random bytes, in hex>
```

**2. The endpoint.** A hostname of its own — `upload.gsdlabs.dev` — that
points at the server directly rather than through Cloudflare. The proxy
caps a request body at 100 MB, and a recording is sent in one request, so a
long recording has to bypass it. The certificate is issued by Let's Encrypt
and renewed automatically.

The host's half of the setup is one script:

```sh
bash scripts/install-upload-endpoint.sh
```

The DNS record is not made by the script: the hostname has to point at the
server before the certificate can be issued, and the record must be
**DNS-only** (grey cloud), or the proxy's 100 MB cap applies to it again.

**3. In Voice Recorder Pro.** Set the export URL to the endpoint, with the
secret in the path:

```
https://upload.gsdlabs.dev/<the secret>/
```

Then share a recording and choose the POST export. It should appear in the
recordings list within a few minutes.

### What it costs

Transcription costs exactly what it costs for an upload: AssemblyAI charges
per audio hour, and the receiver buys no extra service calls. A recording
that is pushed twice is transcribed once.

### Things worth knowing

- **The endpoint is closed.** A request without the secret is refused and
  nothing is written. The secret is compared in constant time and never
  appears in a log or a response.
- **The endpoint is bounded.** One push may not be larger than 512 MB, and
  the receiver accepts at most 2 GB an hour — a leaked secret should not be
  able to fill the server's disk or the AssemblyAI bill.
- **The same recording is transcribed once**, however many times it is
  pushed. The authority is the file's contents, not its name.
- **The recording keeps the time it was made.** VRP's recordings carry no
  usable date of their own, so the time is read out of the file name VRP
  sends (`Jeff Aloqiot 11 December 2026 140009.m4a`). A recording whose
  name holds no timestamp falls back to the time it arrived.
- **The Drive route is still there**, and is still the way to move a long
  recording that is already on a computer.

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
