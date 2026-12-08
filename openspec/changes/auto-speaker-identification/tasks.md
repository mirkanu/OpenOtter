# Tasks

## 1. Known-speaker list storage

- [x] 1.1 Add the known-speaker list, the mode (names or roles) and the enable flag to `src/lib/settings.ts`, stored in the `settings` table alongside the notification address, and verify the values round-trip through a read after a write
- [x] 1.2 Add a way to clear the list and verify a cleared list reads back as unset and that identification is reported as off

## 2. AssemblyAI identification

- [x] 2.1 Add the function that identifies the speakers of a completed transcript, through the Speech Understanding API, keyed by the transcript's original diarisation labels, and verify the request carries the known-speaker list only when one is configured
- [x] 2.2 Verify against the live API that the call returns a label-to-name mapping, using a probe that decrypts the credential without printing it and checks the stored fingerprint first

## 3. Single-speaker guard

- [x] 3.1 Add a check that skips identification when the transcript contains exactly one distinct speaker label, and verify a two-speaker transcript is identified while a one-speaker transcript is left alone and no identification call is made for it

## 4. Storing and seeding names

- [x] 4.1 Extend the recordings table with a column for the automatically assigned names and one for the AssemblyAI transcript id, added idempotently alongside the other migrations in `src/lib/database.ts`, and verify both columns exist after the migration runs twice
- [x] 4.2 Store the automatic names when a transcript completes, keeping them separate from the owner's manual map, and verify a stored recording reports both the automatic assignment and the manual override
- [x] 4.3 Make the stored manual name win over the automatic name in the read path used by the transcript display, the transcript email and the Markdown export, and verify each shows the manual name when one is set and the automatic name when it is not
- [x] 4.4 Apply the naming in the browser poll completion path (`src/app/api/transcribe/[jobId]/route.ts`) and the reconcile completion path (`src/lib/pending-jobs.ts`), and verify both produce the same stored names for the same transcript
- [x] 4.5 Keep the owner's manual names out of the automatic column, so that a later automatic assignment cannot overwrite a manual correction

## 5. Settings screen

- [x] 5.1 Add the known-speaker list, the mode and the enable control to `src/app/api/settings/route.ts` and `src/components/SettingsForm.tsx`, and verify a saved list is returned by a subsequent read of the settings endpoint
- [x] 5.2 Verify the credential list on the settings screen is unchanged — the known-speaker list appears as a preference and not among the credentials

## 6. Naming an existing transcript

- [x] 6.1 Add the endpoint that names a stored transcript without re-transcribing it, and verify no new transcription is submitted for it and that its stored text is unchanged
- [x] 6.2 Recover the AssemblyAI transcript id of a recording recorded before the app stored it, by matching the stored utterances against the account's transcripts, and verify the 27 recordings already in the production database can be named through the endpoint
- [x] 6.3 Verify recordings whose audio has expired are named without the audio file being read

## 7. Verification

- [x] 7.1 Write `scripts/verify/verify-auto-speaker-identification.sh` following the pattern of the existing verifiers, covering the settings round-trip, the single-speaker guard, the manual-over-automatic precedence and the request payload, and verify it passes
- [x] 7.2 Document the known-speaker list, what identification does and does not do, and its per-hour cost in `README.md`, and verify the documented steps match the settings screen
