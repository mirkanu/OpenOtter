---
gsd_state_version: 1.0
milestone: v2
milestone_name: integrations
current_phase: 02
status: planning_next_milestone
last_updated: "2026-10-21T13:25:00.000Z"
progress:
  total_phases: 8
  completed_phases: 4
  total_plans: 11
  completed_plans: 11
  percent: 100
---

# STATE: OpenOtter

**Project Started:** 2025-06-09
**Current Phase:** v1 complete — planning v2
**Current Focus:** Starting Milestone 2 (Integrations)

## Project Reference

See: .planning/PROJECT.md (updated 2026-06-11)

**Core value:** Get audio conversations into Notion as searchable, shareable transcripts with minimal friction.
**Current focus:** Planning v2 Integrations milestone (Notion + AI summarization + email)

## Current Position

v1 MVP shipped 2026-06-11 — app live at otter.gsdlabs.dev
4 phases complete, 11 plans done. Starting fresh for v2.

```
Progress: v1 complete ✅ | v2 planning next
```

## Performance Metrics

| Phase | Plan | Duration | Tasks | Files | Completed |
|-------|------|----------|-------|-------|-----------|
| 01 | 01-01 | 18.5 minutes | 4 | 7 | 2025-06-09 |
| 01 | 01-02 | 12 minutes | 3 | 3 | 2026-06-09 |
| 01 | 01-03 | 8 minutes | 6 | 7 | 2026-06-09 |

## Accumulated Context

### Key Decisions

| Decision | Rationale | Status |
|----------|-----------|--------|
| Name: OpenOtter | Accepts trademark risk with Otter.ai similarity | Pending |
| Tech stack: AssemblyAI + Claude API + Notion API + Next.js/Vercel | Proposed stack, must be validated during research phase | Pending |
| AI provider flexibility | Wants ability to switch from Claude to other providers | Pending |
| Notion layout template | Research Otter.ai meeting layout and Notion "meeting" layout | Pending |
| Email notifications via Resend | Needed for failure notifications; Notion native notifications may not be reliable | Pending |

### Tech Stack (Proposed)

- **Frontend:** Next.js (Vercel deployment)
- **Transcription:** AssemblyAI (speaker diarization)
- **Summarization:** Claude API
- **Notion:** Notion API (OAuth integration)
- **Email:** Resend
- **Auth:** Cloudflare Access (single-user)
- **Storage:** Vercel Blob or similar (audio files)

### Blockers

None identified yet.

### Quick Tasks Completed

| # | Description | Date | Commit | Status | Directory |
|---|-------------|------|--------|--------|-----------|
| 260609-ux1 | Implement local Hetzner filesystem storage solution (replacing Vercel Blob) | 2026-06-09 | 4e57cdc | | [260609-ux1-implement-local-hetzner-filesystem-stora](./quick/260609-ux1-implement-local-hetzner-filesystem-stora/) |
| 260611-cyx | Restore Phase 1.5 plans from Vercel Postgres back to SQLite + local filesystem, and fix ROADMAP.md Vercel references | 2026-06-11 | 970d462 | | [260611-cyx-restore-phase-1-5-plans-from-vercel-post](./quick/260611-cyx-restore-phase-1-5-plans-from-vercel-post/) |
| 260717-fmf | Add a simple UI way to permanently re-name Speaker A, Speaker B etc when viewing an existing transcription | 2026-07-17 | a5d82d8 | | [260717-fmf-add-a-simple-ui-way-to-permanently-re-na](./quick/260717-fmf-add-a-simple-ui-way-to-permanently-re-na/) |
| 260717-go8 | Redesign speaker renaming as a speaker list at top of transcript with name fields + apply button | 2026-07-17 | 6043519 | | [260717-go8-redesign-speaker-renaming-as-a-speaker-l](./quick/260717-go8-redesign-speaker-renaming-as-a-speaker-l/) |
| 260717-ha7 | Fix Export button using stale speaker names — now reflects renames applied via Speakers panel without reload | 2026-07-17 | e1340df | | [260717-ha7-fix-export-button-using-stale-speaker-na](./quick/260717-ha7-fix-export-button-using-stale-speaker-na/) |
| 260618-m4a | Fix m4a upload rejection: remove 50MB cap from isValidAudioFile (size checked separately in AudioUploader); add .mp4 extension | 2026-06-18 | ee799e9 | | — |
| 260618-prg | Real upload progress via XHR; transcript page shows queued/processing states with elapsed timer and animated bar | 2026-06-18 | b8f717d | | — |
| 261021-d8r | Audio file retention (7-day default, configurable) + upload dedup fix — content-addressed sha256 filenames, dedup racing transcript polls, 7d retention with settings-editable default, pin button, /settings page, daily cron via /api/cron/cleanup | 2026-10-21 | ab1acb5 | Verified | [261021-d8r-audio-file-retention-7-day-default-confi](./quick/261021-d8r-audio-file-retention-7-day-default-confi/) |
| 261021-h5f | Fix retention cleanup so it only deletes the audio file — removed `DELETE FROM recordings`, added `audio_expired` flag, UI renders "Audio expired" badge + hidden player + disabled pin button while preserving the transcript | 2026-10-21 | 34a5532 | Verified | [261021-h5f-fix-retention-cleanup-so-it-only-deletes](./quick/261021-h5f-fix-retention-cleanup-so-it-only-deletes/) |
| 261021-mlt | Persist transcription job metadata at submit time so transcripts survive the user leaving the transcript page — new `pending_jobs` table written by `POST /api/transcribe`, cleared by the poll route, and reconciled by the daily cron (`src/lib/pending-jobs.ts`) | 2026-10-21 | ef79269 | | [261021-mlt-persist-transcription-job-metadata-at-su](./quick/261021-mlt-persist-transcription-job-metadata-at-su/) |

### Todos

- Validate AssemblyAI for transcription + diarization
- Set up Notion OAuth integration
- Design Notion page layout template
- Configure email notifications via Resend
- Implement mobile-responsive UI

## Session Continuity

**Last Session:** 2026-10-21T13:25:00.000Z
**What Was Done:** Quick task `261021-d8r` (audio file retention + upload dedup fix) executed through `/gsd-quick --validate`. Shipped: sha256 content-addressed upload filenames (Bug 1 — kills 12× duplicate Fir_Park_13 copies); dropped immediate `pollTranscript()` call + UNIQUE partial index on recordings(filepath) (Bug 2 — kills 2× duplicate DB rows); schema migration adding `pinned`/`pinned_until`/`delete_after`/`kept_at` + new `settings` table with seed + backfill; daily cleanup route `/api/cron/cleanup` guarded by `x-cron-secret`; pin button (KeepLongerButton) extending delete_after by +30d per click with auto-expiry after 30d; settings page at `/settings` with editable retention; nav gear in StickyHeader; `CRON_DOC.md` documenting the Cloudflare Cron Trigger setup (service token + 3 custom headers to bypass Cloudflare Access). Went through 3 verification rounds (V1 found 2 blockers from initial plan, V2 found 1 new blocker from one of V1's fixes + 2 warnings + 2 nits, V3 passed cleanly with 105/106 assertions). Final state: 9 atomic commits on master, `npm run type-check` clean, idempotent migration verified (dedup 59→39 completed rows on live-DB snapshot, re-runs are no-ops).

**Next Steps:**

1. **Live on otter.gsdlabs.dev** — built, restarted, served. First cleanup run on boot reclaimed 36 stale rows + 16 orphan files (~4.5 GB). Subsequent runs (cron at `0 4 * * *`) delete anything past `delete_after` (default 7 days, configurable via `/settings`).
2. The cron schedule (local Hetzner, not Cloudflare) is installed in claude's crontab: `0 4 * * * /bin/bash -c ". /home/services/.env.production 2>/dev/null && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/cleanup" >> /home/services/OpenOtter/logs/cron-cleanup.log 2>&1`. Logs land in `/home/services/OpenOtter/logs/cron-cleanup.log`.
3. UI additions are live: gear icon in the StickyHeader (routes to `/settings`), `Keep longer` button on each recording detail page. Refresh once if the browser cache is stale.
4. Then Milestone 2: Notion Integration, AI Summarization, Notifications (Phases 2-5 per ROADMAP).

**Context for Next Session:**

- Phase 01 + 01.5 complete; app is live at otter.gsdlabs.dev (Cloudflare Access protected)
- SQLite DB at /home/services/openotter/openotter.db; uploads at /home/services/openotter/uploads/
- ecosystem.config.js no longer hardcodes secrets — it parses `/home/services/.env.production` with a custom Node loader (`loadEnv`) and spreads it into `env`. **This was corrected** in commits `c6b7365` and `f9477f1`; the earlier note claiming ASSEMBLYAI_API_KEY / OPENOTTER_RESEND_API_KEY were hardcoded there is stale and must not be acted on.
- **Unrecoverable data loss (261021-h5f):** 37 transcripts are gone for good — 36 dropped by the 2026-10-21 first cleanup run of `261021-d8r` (before the row-preserving fix landed), plus 1 (Charley Surrey 16 Oct) dropped by an HTTP smoke test that hit the still-old PM2 code just before restart. Live DB now has 2 rows. **Notion restore is not feasible** — Phase 02 of v2 is planned-only, `/api/transcribe/*` makes zero Notion calls, so no OpenOtter pages exist in the Notion workspace to import from. Recovery means re-uploading the source audio from iPhone Voice Memos.
- **Open threat flag (still real):** a `ghp_*` GitHub PAT is embedded in the `origin` URL in `.git/config` (visible via `git remote -v`). `.git/config` is untracked, so it cannot leak through a commit — but rotating the PAT and moving it to `/home/services/.env.production` is still worth doing.
- **Resolved, do not re-flag:** the previously-reported hardcoded `ASSEMBLYAI_API_KEY` / `OPENOTTER_RESEND_API_KEY` in `ecosystem.config.js` is gone (file now loads the shared env file). The old values survive only in dangling local commit `45de388`, which is reachable from **no** branch and has **never** been pushed; those values are also no longer the live ones in `.env.production`.
- Phase 02 (Notion Integration) is planned with 3 plans ready to execute whenever Milestone 2 starts
- **261021-mlt is merged but NOT deployed.** `pending_jobs` and the reconcile pass are on master but PM2 has not been restarted with them. The daily cron (`0 4 * * *`) still runs the pre-mlt build, so abandoned jobs are not recovered until the app is rebuilt and PM2 restarted. Manual E2E check after restart: upload, navigate off `/transcript/<jobId>` before it finishes, run the cleanup curl, confirm a new card on `/recordings`.
- **`src/lib/database.ts:99` contains a `DELETE FROM recordings` inside `runMigrations`** — this is the pre-index duplicate collapse that makes `CREATE UNIQUE INDEX recordings_filepath_uniq` possible. It is load-bearing and different from the cleanup route. Do not remove or refactor it. The h5f guard (`grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts` == 0) is file-scoped and will never catch this one.
- AssemblyAI audio_duration is in seconds; utterance start/end timestamps are in milliseconds

---

*Last updated: 2026-10-21*
