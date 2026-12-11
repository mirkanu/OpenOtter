# Tasks

## 1. The restart script

- [x] 1.1 Add `scripts/restart-with-fresh-env.sh`: restart from the ecosystem config (`pm2 start ecosystem.config.js`, no `--update-env`), then `pm2 save`, then verify
- [x] 1.2 Run the PM2 calls under a scrubbed environment (`env -i` with only `PATH`, `HOME` and `PM2_HOME`), so the operator's own environment cannot reach the app or the dump
- [x] 1.3 Resolve the dump's path from PM2 itself (`pm2 jlist` → `PM2_HOME`) rather than assuming `~/.pm2`, and fail loudly if the dump is missing
- [x] 1.4 Set both `dump.pm2` and `dump.pm2.bak` to mode 600 — created 600 under `umask 077`, so they are never world-readable even briefly — and make a wrong mode a failure rather than a warning
- [x] 1.5 Take a `flock` lock so two restarts cannot interleave
- [x] 1.6 Refuse to start a second instance: check that the app is managed by this PM2 daemon, and that the port is free if it is not

## 2. The verification

- [x] 2.1 Check the running process holds every required variable, and that none of them is empty
- [x] 2.2 Compare the running process's values against the environment file's by SHA-256 digest, inside node — presence alone cannot see a stale value, and neither value may enter a shell variable
- [x] 2.3 Check the optional Drive variables only when both places agree on them, so a switched-off Drive source is not a failure but a disagreement is
- [x] 2.4 Classify the transcription route's answer into: healthy, missing master key, mismatched master key, no credential stored, route absent, no answer, rejected early, unexpected — every case except "healthy" is a failure with its own message
- [x] 2.5 Read the settings route's `secret_storage_ready` flag and each credential's stored state, so the check does not depend on the wording of an error message
- [x] 2.6 Print the specific failing condition, never a response body — the settings response carries the owner's email address and speaker names

## 3. The verifier

- [x] 3.1 Add `scripts/verify/verify-fix-stale-pm2-environment.sh`, exercising the script's classifications against fixtures: every transcript-route answer, every settings-route answer, a stale value, a missing variable, an empty value, and the Drive variables present, absent and disagreeing
- [x] 3.2 The verifier must not touch the production host, the live database or the live uploads, and must make no paid AssemblyAI call

## 4. Proving it on the production host

- [x] 4.1 Reproduce the original failure: remove the master key from the ecosystem config, restart, and confirm the script fails and names it
- [x] 4.2 Reproduce a wrong master key (valid format, wrong value) and confirm the script fails and names the mismatch
- [x] 4.3 Reproduce a stale value: change the environment file without restarting, and confirm the script fails and names the variable
- [x] 4.4 Reproduce an absent route: rename the transcription route and confirm the script fails — the previous version of the script reported success here
- [x] 4.5 Reproduce a Drive remote the process never received, and confirm the script fails and names the variables
- [x] 4.6 Confirm the whole-PM2-daemon-restart scenario against the fix: `systemctl restart pm2-claude.service`, and the resurrected process comes back with the right environment
- [x] 4.7 Restore production and confirm the app, the tunnel and the owner's recording are intact

## 5. The documentation

- [x] 5.1 Point the README's deploy step at the restart script, and say that it is an environment script rather than a code deploy
- [x] 5.2 Replace the `pm2 reload openotter` instruction in the Drive change's owner steps with the restart script
