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

## Branch hygiene

**One branch per piece of work, and close it when the work lands.** This is a
standing convention, not a suggestion — follow it without being asked.

- **Name branches** `<type>/<issue-number>-<slug>`, matching the history:
  `chore/migrate-to-gsd-dev-1`, `feat/3-settings-api-key-management`,
  `fix/3-review-findings`. Types in use: `feat`, `fix`, `chore`, `docs`.
- **A branch is created when the work starts, not before.** The OpenSpec
  change and its issue number come first; the branch name carries both.
- **Work lands as a PR**, then `master` is fast-forwarded to it. `master` is
  what production tracks — the VPS checkout pulls `master`, so nothing else
  ever reaches the running app.
- **Delete the branch once it is merged**, locally and on the remote:
  `git branch -d <name>` and delete the remote ref. Merged branches are
  clutter, and a stale branch is a trap for the next session.
- **Remove the worktree when the work is done**, and move the session back to
  `~/projects/OpenOtter` first — a worktree holds its branch, so the main
  checkout cannot check that branch out until the worktree is gone.
- **Leave `master` checked out in `~/projects/OpenOtter`** and keep it in sync
  with `origin`. That is the project's canonical working copy.
- Small exceptions (a typo, a one-line doc fix) still get a branch: the
  review gate reviews a branch, and consistency costs nothing.

## Box edits

After editing a contract in `~/infra/contracts/`, run `gsd-init --global` and
confirm with `gsd-init --list`. Credentials are read through `secret` only.
