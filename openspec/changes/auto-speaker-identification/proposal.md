# Proposal

## Why

Today a recording's speakers are anonymous: AssemblyAI's diarization labels them
`Speaker A`, `Speaker B`, and the owner renames them by hand on each recording
(`PATCH /api/recordings/[id]` → `speaker_names_json`). For a single-user tool
that is repeated friction on every transcript, and it is friction that grows
with the number of speakers.

AssemblyAI now offers Speaker Identification on the same diarized transcript:
it replaces the generic labels with real names or roles, inferred from the
conversation, with no voiceprint enrollment. This was verified live against the
production credential (see design.md) — both the request-time and the
after-the-fact forms return a label→name mapping that lands directly on the
utterances.

The work is now: let the owner declare who might be speaking, and have the
transcript arrive already named.

## What Changes

- The owner can list the people who appear in their recordings (names, or
  roles when names are unknown), and choose whether identification runs at all.
- Transcriptions request Speaker Identification from AssemblyAI when that list
  is configured, and the returned labels are real names or roles instead of
  `Speaker A` / `Speaker B`.
- A recording with only one speaker is left alone: no name is invented for a
  lone voice, because there is nothing to disambiguate.
- The auto-assigned names seed the existing per-recording speaker-name map, so
  the current rename UI shows them as the starting values and the owner can
  still override any of them by hand.
- Speaker Identification can also be applied to a transcript that was already
  transcribed, so the 27 existing recordings can be named without being
  re-transcribed.

**Not in this change:** voiceprint enrolment and cross-recording speaker
recognition (recognising the same person across different recordings).
AssemblyAI does not offer it, and it is a substantially larger build.

## Capabilities

### New Capabilities

- `transcript-speakers`: how a recording's speakers are identified and named —
  the known-speaker list, when identification runs, what happens to a
  single-speaker recording, and how automatic names interact with the owner's
  manual overrides.

### Modified Capabilities

- `api-credentials`: none. The known-speaker list is a plain preference, not a
  credential, so it does not belong in the encrypted credential store. It is
  stored the same way as the notification address — in the `settings` table.

## Impact

- `src/lib/assemblyai.ts` — `submitTranscription` gains the
  `speech_understanding` request; a new function applies identification to an
  existing transcript.
- `src/lib/settings.ts` — the known-speaker list and the
  enable/disable flag, stored in the `settings` table.
- `src/lib/recording-store.ts` — recording the auto-assigned names so the
  existing rename UI and the transcript email show them.
- `src/app/api/recordings/[id]/route.ts` — the existing rename endpoint keeps
  its behaviour; the change is only what seeds it.
- `src/app/api/settings/route.ts` and `src/components/SettingsForm.tsx` — the
  owner edits the known-speaker list from the settings screen.
- `src/app/api/transcribe/[jobId]/route.ts` and `src/lib/pending-jobs.ts` —
  the two completion paths, so both name the speakers the same way.

**Cost:** Speaker Identification is an AssemblyAI add-on priced at +$0.02 per
audio hour at the default "low" effort, and +$0.10 per audio hour at "medium"
effort. It applies only to recordings that are transcribed while the feature is
enabled, and only when the owner has configured a known-speaker list — an
unconfigured app transcribes exactly as it does today, at today's cost.
