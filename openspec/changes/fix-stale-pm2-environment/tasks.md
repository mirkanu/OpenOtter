# Tasks

## 1. The restart script

1.1. Add `scripts/restart-with-fresh-env.sh`: restart from the ecosystem
     config (`pm2 start ecosystem.config.js`, no `--update-env`), then
     `pm2 save`, then verify.
1.2. Run the PM2 calls under a scrubbed environment (`env -i` with only
     `PATH`, `HOME` and `PM2_HOME`), so the operator's own environment
     cannot reach the app or the dump.
1.3. Resolve the dump's path from PM2 itself (`pm2 jlist` → `PM2_HOME`)
     rather than assuming `~/.pm2`, and fail loudly if the dump is
     missing.
1.4. Set both `dump.pm2` and `dump.pm2.bak` to mode 600, and make a wrong
     mode a failure rather than a warning — the dump holds the whole
     shared estate environment, secrets included.
1.5. Take a `flock` lock so two restarts cannot interleave.
1.6. Refuse to start a second instance: check that the app is managed by
     this PM2 daemon, and that the port is free if it is not.

## 2. The verification

2.1. Check the running process holds every required variable, and that
     none of them is empty.
2.2. Compare the running process's values against the environment file's
     **by SHA-256 digest** — presence alone cannot see a stale value.
2.3. Check the optional Drive variables only when the environment file
     defines them, so a switched-off Drive source is not a failure.
2.4. Classify the transcription route's answer into: healthy, missing
     master key, mismatched master key, no credential stored, route
     absent, no answer, rejected early, unexpected. Every case except
     "healthy" is a failure, with its own message.
2.5. Read the settings route's `secret_storage_ready` flag and each
     credential's stored state, so the check does not depend on the
     wording of an error message.
2.6. Print the specific failing condition, never a response body — the
     settings response carries the owner's email address and speaker names.

## 3. The verifier

3.1. Add `scripts/verify/verify-fix-stale-pm2-environment.sh`, exercising
     the script's classifications against fixtures: every transcript-route
     answer, every settings-route answer, a stale value, a missing
     variable, an empty value, and the Drive variables present and absent.
3.2. The verifier must not touch the production host, the live database
     or the live uploads, and must make no paid AssemblyAI call.

## 4. Proving it on the production host

4.1. Reproduce the original failure: remove the master key from the
     ecosystem config, restart, and confirm the script fails and names it.
4.2. Reproduce a wrong master key (valid format, wrong value) and confirm
     the script fails and names the mismatch.
4.3. Reproduce a stale value: change the environment file without
     restarting, and confirm the script fails and names the variable.
4.4. Reproduce an absent route: rename the transcription route and
     confirm the script fails — the previous version of the script
     reported success here.
4.5. Confirm the whole-PM2-daemon-restart scenario against the fix:
     `systemctl restart pm2-claude.service`, and the resurrected process
     comes back with the right environment.
4.6. Restore production and confirm the app, the tunnel and the owner's
     recording are intact.

## 5. The documentation

5.1. Point the README's deploy step at the restart script, and say that
     it is an environment script rather than a code deploy.
5.2. Replace the `pm2 reload openotter` instruction in the Drive change's
     owner steps with the restart script.
