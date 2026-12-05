# OpenOtter — agent instructions

The four box-wide contracts (verbosity, non-programmer, collaboration, host
infrastructure) are **not repeated here**. They load automatically in every
session on this box from the global instructions file `~/infra/agent/AGENTS.md`,
generated from `~/infra/contracts/` by `gsd-init --global`.

## What this is

A single-user, mobile-first web app: upload an audio file, AssemblyAI
transcribes it with speaker diarization, it is summarised and pushed into the
owner's Notion workspace, and an email fires when it lands or fails. Live at
https://otter.gsdlabs.dev, running under pm2 on the production host
(`ssh oldvps`, `/home/services/OpenOtter`, port 3009).

This working copy lives on gsd-dev at `~/projects/OpenOtter`. It is a
development copy — production is untouched and still runs on the VPS.

## Read before planning

The planning workflow on this box is **OpenSpec**.

- `openspec/config.yaml` — the project context every proposal inherits: the
  stack, the constraints, the traps
- `openspec/changes/` — where new work goes. One directory per change, each
  with a proposal, a spec delta, a design and tasks
- `openspec/specs/` — the behaviour contracts, once a change is archived

The OpenSpec skills — `openspec-propose`, `openspec-apply-change` and the
rest — are installed for the whole machine in `~/.agents/skills/`. They are
not in this repository.

**`.planning/` is frozen history.** Plain markdown, readable, never written
by anything now. It holds the GSD-era phases, plans and decisions — read it
when you need to know *why* the project is the way it is.

## Running it here

```bash
scripts/dev-local.sh          # dev server on :3000 with Doppler secrets
scripts/dev-local.sh build    # production build
npm run type-check            # tsc --noEmit
```

The dev server binds to port 3000 (Next's default), not the production 3009.

- Credentials are never in a file. `scripts/dev-local.sh` wraps the `secret`
  wrapper, which injects them into one command and prints nothing.
- `.env.local` holds only local paths and non-secret settings. It is
  gitignored.
- The database is `openotter.db` in the project root: a snapshot of the
  production SQLite file. 23 recordings, 3 with audio, 20 with the audio
  expired and the transcript kept. Its `filepath` column was rewritten to
  this box's `UPLOAD_DIR`; the production values still point at the VPS.
- `uploads/` holds the 3 surviving audio files. The other 20 were deleted by
  the production cleanup cron.

## Things that will bite

- **AssemblyAI costs money per audio hour.** Any change to the upload or
  transcription path has to state what it does to spend.
- **The Resend key is send-only.** `OPENOTTER_RESEND_API_KEY` in Doppler is
  the live key, taken from the shared estate env, not from the copy that was
  in the project's own `.env.local` on the VPS — that one is dead
  (Resend answers 400 "invalid").
- **The project's Anthropic key is dead.** `OPENOTTER_ANTHROPIC_API_KEY`
  answers 401. No code reads it today, but rotate it before relying on it.
- **`better-sqlite3` is synchronous.** No `await` on its calls.
- **`ecosystem.config.js` is the production process definition** and must
  stay free of secrets — it loads the shared estate env at runtime.

## Deploy surface

Production is a pm2 process on the VPS, not a compose service, so it is not
in the deploy allow-list (`~/projects/admin/docs/deploy/TARGETS.md`). Do not
add it there without changing that document and its gate.

## Verification convention

One verifier per change: `scripts/verify/verify-<change>.sh`, named to match
the change it proves.

## Box edits

After editing a contract in `~/infra/contracts/`, run `gsd-init --global` and
confirm with `gsd-init --list`. Credentials are read through `secret` only.
