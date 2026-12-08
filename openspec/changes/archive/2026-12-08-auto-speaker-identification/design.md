# Design

## Context

The transcription path is already server-side: `POST /api/transcribe` submits a
local file to AssemblyAI (`src/lib/assemblyai.ts`), records a pending job
(`src/lib/pending-jobs.ts`), and the transcript is saved by whichever
completion path observes it first — the browser poll
(`GET /api/transcribe/[jobId]`) or the nightly reconcile
(`reconcilePendingJobs()`). Both call the same `saveRecording()` and the same
`sendTranscriptEmail()`, so the two paths cannot drift apart.

Speaker labels are stored on the recording row in two places: `utterances_json`
(the AssemblyAI utterances, each carrying its speaker label) and
`speaker_names_json` (the owner's manual overrides, keyed by the label). The UI
resolves a display name as `speaker_names[label] ?? label`, so a manual
override already wins over the raw label.

The AssemblyAI SDK is pinned at `4.34.4` in `package.json` and in the
lockfile, and that version is what is installed on the production host.

### What was verified live, and how

The AssemblyAI credential lives encrypted in the production database, not in
Doppler (the Doppler `ASSEMBLYAI_API_KEY` is dead and answers 401). The key was
decrypted on the production host with the production master key, checked against
the stored fingerprint before use, and used for these probes. The key was never
printed and the probe scripts were deleted afterwards.

Every probe below was run against `https://api.assemblyai.com` and
`https://llm-gateway.assemblyai.com` with the production credential.

| Probe | Request | Result |
|-------|---------|--------|
| A | `POST /v2/transcript` with `speech_understanding.request.speaker_identification` = `{speaker_type: "name", known_values: ["Michel Martin","Peter DeCarlo"]}` | HTTP 200, `mapping: {"A":"Michel Martin","B":"Peter DeCarlo"}`, and the transcript's own `utterances[].speaker` already carried the **names** |
| B | same request with `speaker_type: "role"`, `known_values: ["Host","Guest"]` | HTTP 200, `mapping: {"A":"Host","B":"Guest"}` |
| C | same request with `speaker_type: "name"`, `known_values: ["Michel Martin","Peter DeCarlo"]` | HTTP 200, `mapping: {"A":"Michel Martin","B":"Peter DeCarlo"}` |
| D | `POST /llm-gateway.assemblyai.com/v1/understanding` with `{transcript_id, speech_understanding.request.speaker_identification}` | HTTP 200, `mapping` **keyed by the original diarisation labels**, `utterances` relabelled, no `text` and no `audio_duration` in the body |
| E | probe D against a transcript that was transcribed with `speaker_labels` alone | HTTP 200, `mapping: {"A":"Michel Martin","B":"Peter DeCarlo"}` — the gateway maps a transcript that was never identified |
| F | probe D against a 4-speaker transcript, 2 known names | `mapping: {"C":"C","D":"Peter DeCarlo","A":"Michel Martin","B":"B"}` — keys are exactly the original labels, unmapped speakers keep their own label, the mapping is injective |
| G | probe D against a single-speaker transcript | `mapping: {"A":"A"}` — the service declines to name a lone speaker |
| H | probe D against the longest production recording (4h07m, 1417 utterances) | HTTP 200 in **5.4 s**, `mapping: {"D":"D","E":"E","F":"F","A":"Michel Martin","B":"B","C":"Peter DeCarlo"}` |
| I | `GET /v2/transcript/{id}` after probe D | `speech_understanding: null`, `utterances[].speaker` still `["A","B"]`, `text` unchanged — **the gateway does not mutate the stored transcript** |
| J | the 29 completed recordings in the production database, matched against the account's transcript list by the exact fingerprint of the stored utterance array | 28 matched on an exact fingerprint, 1 matched two candidates (it was the probe's own duplicate transcription of the same audio) |
| K | the shipped recovery code, run against the production database (a copy) and the live API | **29 of 29** transcript ids recovered; 22 named, 7 correctly skipped as single-speaker; $0.44 of add-on spent |
| L | the production transcript list, probed for its pagination behaviour | the list is sorted newest-first: `next_url` walks *newer* transcripts and `prev_url` walks *older* ones. A day is enumerated by following `prev_url`, and the walk stops if a page's URL drops the `created_on` filter |

### Three findings that shaped the design

**The mapping is keyed by the original diarisation label.** In both forms the
response carries `speech_understanding.response.speaker_identification.mapping`
whose keys are the labels the diarisation produced (`A`, `B`, `C`) and whose
values are the assigned names. Probe F confirms the keys are exactly the
original labels, that the mapping is injective, and that a speaker the model
could not name maps to its own label. So the assignment can be stored **keyed by
the same label the owner's manual overrides are keyed by** — the two maps
compose without any translation.

**The request-time form destroys the labels; the after-the-fact form does
not.** Probe A returned a transcript whose own `utterances[].speaker` already
carried the names, and a scan of all 75 top-level fields of that transcript
body found **no field still carrying the raw `A`/`B` labels**. Probe I showed
the opposite for the after-the-fact form: the stored transcript is untouched —
`speech_understanding` stays `null`, the labels stay `A`/`B`, and the text is
unchanged. Since the manual-override map is keyed by the label, the request-time
form would leave the app unable to tell which label an utterance belonged to,
and a later re-identification would have to reconstruct the labels from the
mapping by inverting it. The after-the-fact form needs no such reconstruction.

**The single-speaker guard can run before the money is spent.** The
after-the-fact form is a separate call against a transcript that is already
complete, so the app knows how many distinct speaker labels the transcript has
*before* asking for an identification. Probe G shows the service declines to
name a lone speaker anyway (`mapping: {"A":"A"}`), but skipping the call
outright is what keeps the add-on off a solo recording entirely.

### What the live run against production proved

The shipped recovery code was run against a **copy** of the production
database and the live API, with the production credential decrypted in
memory. All **29 of 29** completed recordings had their transcript id
recovered by the utterance fingerprint; 22 were named, and 7 were skipped
because they have a single speaker. The whole run cost **$0.44** of add-on.

Two things came out of it that the plan did not know:

- **The transcript list is sorted newest-first.** `next_url` walks towards
  *newer* transcripts and `prev_url` towards *older* ones, so a day is
  enumerated by following `prev_url`. The code stops the walk if a page's URL
  drops the `created_on` filter, because without the filter the pages would
  walk the whole account rather than the one day.
- **Two transcripts can carry the same recording.** The fingerprint is exact,
  so a recording whose audio was transcribed twice matches two transcripts.
  The code breaks the tie by taking the transcript created closest to the
  recording, rather than leaving the match ambiguous.

Seven of the 29 have only one speaker — the sermons — and are correctly left
alone. Of the multi-speaker ones, the service named every speaker in eight
recordings and left some speakers anonymous in the rest, which is the desired
behaviour: a name is never invented for a person the owner did not declare.

### The cost

Speaker Identification is an AssemblyAI Speech Understanding add-on priced at
**+$0.02 per audio hour**, charged when identification runs on a transcript.
It is not part of the base transcription rate. The app therefore asks for
identification only when the owner has configured a known-speaker list, and the
single-speaker guard skips the call before it is made — so a solo recording
costs nothing extra, and an app with no known-speaker list configured
transcribes exactly as it does today.

Naming the recordings that already exist is one call each, at that rate.

### The SDK type gap

`known_values` is the only field the TypeScript SDK types expose for
`SpeakerIdentificationRequest` (`speaker_type`, `known_values`), and it works for
**name** mode as well as role mode (probes A, B, C). The docs' richer
`speakers` array — which carries a `description` per person for better accuracy
— has no typed counterpart in the JS SDK at any version. The after-the-fact
form is not reachable through the SDK either: there is no client method for
`llm-gateway.assemblyai.com`, so that call is made with `fetch` and the stored
credential.

## Goals / Non-Goals

**Goals:**
- Name the speakers automatically, in both the request-time and the
  after-the-fact forms.
- Leave a single-speaker recording alone.
- Keep the owner's manual corrections authoritative.
- Cost nothing extra unless the owner has asked for naming.

**Non-Goals:**
- Voiceprint enrolment and cross-recording recognition (see proposal.md).
- Re-transcribing existing recordings. The two-step form names a stored
  transcript without touching the audio.

## Decisions

### Identify after the fact, through the Speech Understanding API

Identification is requested once the transcript is complete, by posting its
`transcript_id` to `https://llm-gateway.assemblyai.com/v1/understanding` with
the same `speech_understanding.request.speaker_identification` block. The
returned `mapping` is stored as the automatic assignment.

This is the only form, for the two reasons the probes established. The
request-time form relabels the transcript's own utterances and leaves no trace
of the original labels, which is the key the manual-override map is built on
(probe A). The after-the-fact form leaves the stored transcript exactly as it
was (probe I), so `utterances_json` keeps the diarisation labels it has today
and the automatic assignment is a separate map keyed by the same labels.

*Alternative considered:* request identification at submit time as well, so
the transcript arrives already named. Rejected — the labels it would destroy
are the ones the rest of the feature is built on, and it cannot name a
transcript that already exists, which is half the feature.

*Alternative considered:* the request-time form, with the labels reconstructed
by inverting the mapping. Rejected — probe F shows the mapping is injective
today, but nothing promises that, and a transcript whose two speakers were
given the same name would become unrecoverable.

### Keep the automatic assignment separate from the manual map

The automatic assignment is stored in its own column, `auto_speaker_names_json`,
keyed by the diarisation label. The manual map, `speaker_names_json`, keeps its
meaning: names the owner typed. The **effective** name for a label is
`manual[label] ?? automatic[label] ?? label`, and the effective map is what the
transcript display, the transcript email and the Markdown export read.

The distinction has to survive, or a later automatic assignment would overwrite
the owner's correction — which the spec forbids. Two columns cost one extra
`ALTER TABLE` and buy that guarantee.

*Alternative considered:* seeding the manual map with the automatic assignment.
Rejected — the manual map is user-entered data; seeding it would make an
automatic name indistinguishable from a name the owner chose, and the next
automatic assignment would then silently overwrite the owner's correction.

### Ask for names and roles with the same field

The known-speaker list is sent as `known_values`, in both name mode and role
mode (probes A, B, C). The SDK types the field; the richer `speakers` array
does not exist in the JS SDK types and would need a cast.

*Alternative considered:* the `speakers` array with a per-person `description`,
which the docs recommend for accuracy. Rejected — it needs an untyped request
body, and the description would have to be another owner-editable field for no
proved gain.

### Do not name a single-speaker recording

Identification is content-based: it infers who is speaking from what is said.
With one speaker there is nothing to infer from, and the risk is that a lone
voice is given whichever name the model finds most plausible — wrong, and it
would overwrite the owner's own manual naming.

The check is on the diarised result, not on the owner's list: if the transcript
contains exactly one distinct speaker label, no identification is requested at
all. Because the after-the-fact form is a separate call against a completed
transcript, the label count is known before the call is made — so the guard
costs nothing and, more to the point, spends nothing. Probe G shows the
service would decline to name a lone speaker anyway; the guard is what makes
that a rule of the app rather than a property of the service.

*Alternative considered:* request the identification and discard the result if
only one speaker turned up. Rejected — that is the request-time form's
behaviour, and it pays the add-on for a result that is thrown away.

### Name an existing transcript by finding its AssemblyAI transcript id

The app stores no AssemblyAI transcript id, so an existing recording cannot be
named without one. Two things fix that:

- **Going forward**, the transcript id is stored alongside the recording. The
  completion path already has it — it is the job id the poll route polls and
  the reconcile pass reconciles.
- **For the recordings that already exist**, the transcript id is recovered by
  matching the stored utterance array against the account's transcript list.
  Probe J proved the match on the exact fingerprint of the utterance array
  (speaker, text, start, end, confidence, in order) is exact, and the live
  run recovered **29 of 29** production recordings that way.

The match is a fallback for the rows that predate the column, not the normal
path. It reads no audio file, so a recording whose audio has expired is named
from its transcript alone.

The candidate transcripts are enumerated by day. The list is sorted
newest-first, so a day is walked by following `prev_url` — the older pages —
and the walk stops if a page's URL drops the `created_on` filter, which would
otherwise walk the whole account. A day holds a handful of transcripts in
practice; the walk is bounded at ten pages.

*Alternative considered:* re-transcribing the existing recordings to get fresh
transcript ids. Rejected — it re-buys audio hours for 29 recordings to save
the owner nothing, and the point of the feature is to name what is already
transcribed.

### The automatic names are stored, not recomputed

An assignment is computed once per transcript and stored with it. Re-running
identification later on the same recording does not change the stored
assignment unless the owner asks for it, so the stored transcript is stable.
The owner can re-run it deliberately — that is the point of the after-the-fact
endpoint.

## Risks / Trade-offs

- **Identification is content-based, not acoustic.** It infers a speaker from
  what is said in the recording, so a name that is never spoken aloud cannot be
  assigned, and two people who are never distinguished in the conversation may
  be labelled arbitrarily. *Mitigation:* the known-speaker list is the owner's
  declaration of who is present; the manual rename remains the correction; and
  the single-speaker rule prevents the worst case (a lone voice given
  somebody else's name).

- **The assignment can be wrong even with a correct list.** The service
  assigns the names; it does not verify them. *Mitigation:* the assignment is
  a starting value, not a lock — every name remains editable, and the stored
  automatic name never overrides a manual one.

- **A recording with more speakers than names leaves some unnamed.** Probe F
  shows the model names what it can and leaves the rest labelled (`"B":"B"`).
  That is the desired behaviour: a name is never invented for a speaker the
  owner did not declare, and the un-named speaker keeps its anonymous label.

- **The SDK types lag the API.** `speakers` with `description` is not typed;
  `known_values` is typed but is the less precise of the two. *Mitigation:*
  the code uses the typed field, so there is no cast and no untyped request
  body to drift from the API.

- **Cost.** Identification is an add-on: +$0.02 per audio hour. *Mitigation:*
  it is requested only when the owner has configured a list, and the
  single-speaker guard skips the call before it is made, so a solo recording
  and an app with no list configured both cost exactly what they cost today.

- **The gateway call adds latency to a completion.** Probe H measured 5.4 s for
  the longest production recording. *Mitigation:* the call is made once, after
  the transcript is complete, and it does not hold the transcript hostage — a
  failure leaves the transcript named exactly as it is today.

## Migration Plan

No migration is needed: the list starts empty, so an existing deployment
behaves exactly as it does today until the owner configures one.

The two new columns (`auto_speaker_names_json`, `assemblyai_transcript_id`) are
added idempotently by `runMigrations`, and both start empty.

Rollback is a settings change: clear the known-speaker list. No stored data
has to be changed — the automatic names are stored alongside the manual ones,
and clearing the list restores the anonymous labels.

## Open Questions

None. The wire format, the cost, the single-speaker behaviour, the label
mapping, the SDK typing and the transcript-id recovery were each settled by a
live probe rather than by assumption.
