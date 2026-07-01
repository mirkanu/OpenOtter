---
title: PM2 environment reload after Hetzner disk migration
date: 2026-07-01
context: OpenOtter transcription service failure
---

**Issue:** After migrating data from main disk to second disk on Hetzner VPS, OpenOtter transcription job submissions failed with "Invalid API key" error.

**Root cause:** PM2 process was running with stale environment variables. The `ecosystem.config.js` file correctly specified `loadEnv('/home/services/.env.production')`, which included `ASSEMBLYAI_API_KEY`, but the running PM2 process (ID 7) didn't have this environment variable loaded.

**Why `pm2 reload` wasn't enough:** 
- `pm2 reload openotter --update-env` didn't reload environment variables from ecosystem.config.js
- `pm2 restart` with `--update-env` flag also didn't pick up the new env vars
- The process needed to be fully deleted and recreated: `pm2 delete openotter && pm2 start ecosystem.config.js`

**Verification:** After recreating the process (new ID 10), `pm2 env 10 | grep -i assembly` confirmed the API key was loaded correctly.

**Additional issue found:** Path casing inconsistency between `/home/services/OpenOtter` (project directory, git repo) and `/home/services/openotter/uploads` (lowercase, leftover from migration). Fixed by updating all paths in ecosystem.config.js to use consistent uppercase casing.

**Lesson:** When infrastructure changes require environment variable updates, PM2 processes must be deleted and recreated rather than just reloaded.
