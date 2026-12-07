# Tasks

## 1. Known-speaker list storage

- [ ] 1.1 Add the known-speaker list, the identification mode (names or roles) and the enable flag to `src/lib/settings.ts`, stored in the `settings` table alongside the notification address, and verify the values round-trip through a read after a write
- [ ] 1.2 Add a migration-free way to clear the list and verify a cleared list reads back as unset and that identification is reported as off

## 2. AssemblyAI identification

- [ ] 2.1 Extend `submitTranscription` in `src/lib/assemblyai.ts` to send the `speech_understanding` block with the typed `known_values` field when a list is configured, and verify the request body contains the speaker identification block only when a list is configured
- [ ] 2.2 Add a function that applies identification to an already-completed transcript through the LLM gateway's understanding endpoint, and verify it returns the same utterances with the speakers relabelled
- [ ] 2.3 Verify against the live API that both forms return a label-to-name mapping, using a probe that decrypts the credential without printing it and checks the stored fingerprint first

## 3. Single-speaker guard

- [ ] 3.1 Add a check that discards the assignment when the transcript contains exactly one distinct speaker label, and verify a two-speaker transcript keeps its assignment while a one-speaker transcript keeps its anonymous label

## 4. Storing and seeding names

- [ ] 4.1 Extend the recordings table with a column for the automatically assigned names, added idempotently alongside the other migrations in `src/lib/database.ts`, and verify the column exists after the migration runs twice
- [ ] 4.2 Store the automatic names when a transcript completes, keeping them separate from the owner's manual map, and verify a stored recording reports both the automatic assignment and the manual override
- [ ] 4.3 Make the stored manual name win over the automatic name in the read path used by the transcript display, the transcript email and the Markdown export, and verify each shows the manual name when one is set and the automatic name when it is not
- [ ] 4.4 Apply the naming in the browser poll completion path (`src/app/api/transcribe/[jobId]/route.ts`) and the reconcile completion path (`src/lib/pending-jobs.ts`), and verify both produce the same stored names for the same transcript

## 5. Settings screen

- [ ] 5.1 Add the known-speaker list and the enable control to `src/app/api/settings/route.ts` and `src/components/SettingsForm.tsx`, and verify a saved list is returned by a subsequent read of the settings endpoint
- [ ] 5.2 Verify the credential list on the settings screen is unchanged — the known-speaker list appears as a preference and not among the credentials

## 6. Naming an existing transcript

- [ ] 6.1 Add the endpoint that names a stored transcript without re-transcribing it, and verify no new transcription is submitted for it and that its stored text is unchanged
- [ ] 6.2 Verify the 27 recordings already in the production database can be named through that endpoint, and that recordings whose audio has expired are handled without reading the audio file

## 7. Verification

- [ ] 7.1 Write `scripts/verify/verify-auto-speaker-identification.sh` following the pattern of the existing verifiers, covering the settings round-trip, the single-speaker guard, the manual-over-automatic precedence and the request payload, and verify it passes
- [ ] 7.2 Document the known-speaker list, what identification does and does not do, and its per-hour cost in `README.md`, and verify the documented steps match the settings screen
