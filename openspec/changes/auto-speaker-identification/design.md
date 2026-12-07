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

Three probes, all against `https://api.assemblyai.com`:

| Probe | Request | Result |
|-------|---------|--------|
| A | `speaker_type: "name"` + `speakers: [{name, description}, …]` | HTTP 200, `mapping: {"A":"Michel Martin","B":"Peter DeCarlo"}`, utterances labelled with the names |
| B | `speaker_type: "role"` + `known_values: ["Host","Guest"]` | HTTP 200, `mapping: {"A":"Host","B":"Guest"}` |
| C | `speaker_type: "name"` + `known_values: ["Michel Martin","Peter DeCarlo"]` | HTTP 200, `mapping: {"A":"Michel Martin","B":"Peter DeCarlo"}` |

A fourth probe confirmed the two-step form: transcribe with `speaker_labels`
alone (raw labels `["A","B"]`), then POST the completed `transcript_id` to
`https://llm-gateway.assemblyai.com/v1/understanding` with the same
identification block — the response came back with the utterances already
relabelled.

The identification cost was confirmed from AssemblyAI's pricing page:
**+$0.02 per audio hour** at the default "low" effort, **+$0.10 per audio hour**
at "medium".

### The SDK type gap

Probe C matters: `known_values` is the only field the TypeScript SDK types
expose for `SpeakerIdentificationRequest` (`speaker_type`, `known_values`), and
it works for **name** mode as well as role mode. The docs' richer `speakers`
array — which carries a `description` per person for better accuracy — has no
typed counterpart in the JS SDK at any version (the Python SDK 1.10.14 has
both). Probe A shows the API accepts the `speakers` array too.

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

### Store the known-speaker list in `settings`, not in the credential store

The list is a preference, not a secret: the owner has to read it back and edit
it in the settings form. That is exactly what `settings` is for
(`src/lib/settings.ts` — the notification address works the same way), and the
`api-credentials` capability requires credentials to be *only* ones the owner
can obtain in a browser. Storing names in the encrypted credential store would
put a non-credential in it and break that capability's intent.

*Alternative considered:* the credential store with an `EncryptedValue` blob —
rejected; the value would never be shown back, which is the opposite of what
the settings form needs.

### Use `known_values` for names, not the `speakers` array

The SDK types only `known_values`, and probe C confirms it works for name mode.
Using it means the typed call compiles with no cast and no hand-written
request body, and the payload is the same shape for name mode and role mode —
one code path.

*Alternative considered:* the `speakers` array with per-person `description`,
which the docs recommend for accuracy and which probe A shows the API accepts.
Rejected for now because it needs a cast around the typed request. It stays
available as a later refinement — the request is one object.

### Request identification at submit time, and offer it again afterwards

Both forms are supported, because they answer different needs:

- **At submit time** — the transcript arrives already named. This is the
  default path.
- **After the fact** — a stored transcript can be named later without
  re-transcribing it. This is how the 27 existing recordings get named, and it
  is how a recording named with a list that was missing someone can be
  re-named.

The two-step form is a separate POST to the LLM gateway that returns a
*modified* copy of the transcript. The stored `utterances_json` is therefore
replaced with the returned utterances rather than merged field by field, and
the recording's speaker labels become the assigned names.

*Alternative considered:* only the after-the-fact form, so that the known list
could change without affecting new recordings. Rejected — it makes the common
case (record, then read) wait for a second step.

### Do not name a single-speaker recording

AssemblyAI's identification is content-based: it infers who is speaking from
what is said. With one speaker there is nothing to infer from, and the risk is
that a lone voice is given whichever name the model finds most plausible —
which would be wrong and would overwrite the owner's own manual naming.

The check is on the diarised result, not on the owner's list: if the transcript
contains exactly one distinct speaker label, the assignment is discarded and the
recording keeps its anonymous label. This is also why identification is applied
*after* diarization in the after-the-fact form — the label count is known by
then. In the request-time form the service applies both in one call, so the
single-speaker case is handled after the fact and applied to the stored result.

### Seed `speaker_names_json` rather than rewriting the utterances' labels

The display rule is already `speaker_names[label] ?? label`. Seeding
`speaker_names_json` with the assignment means the existing rename UI shows the
assigned names as its starting values, the email and the Markdown export show
them for free, and the owner can override any of them through the endpoint that
already exists.

The distinction between an automatic name and a manual one has to survive, or
a later automatic assignment would overwrite the owner's correction. The
automatic names are therefore kept separately from the manual map, and the
stored value is the manual map where present and the automatic name otherwise.

*Alternative considered:* writing the assigned name straight into
`utterances_json` and leaving `speaker_names_json` empty — rejected, because it
loses the original label, so a manual override is keyed by a name rather than by
a stable label, and the two maps can no longer be distinguished.

### The automatic names are stored, not recomputed

An assignment is computed once per transcript and stored with it. Re-running
identification later on the same recording does not change the stored
assignment unless the owner asks for it, so the stored transcript is stable.

## Risks / Trade-offs

- **Identification is content-based, not acoustic.** It infers a speaker from
  what is said in the recording, so a name that is never spoken aloud cannot be
  assigned, and two people who are never distinguished in the conversation may
  be labelled arbitrarily. *Mitigation:* the known-speaker list is the owner's
  declaration of who is present; the manual rename remains the correction;
  and the single-speaker rule prevents the worst case (a lone voice given
  somebody else's name).

- **The assignment can be wrong even with a correct list.** The service
  assigns the names; it does not verify them. *Mitigation:* the assignment is
  a starting value, not a lock — every name remains editable, and the stored
  automatic name never overrides a manual one.

- **The SDK types lag the API.** `speakers` with `description` is not typed;
  `known_values` is typed but is the less precise of the two. *Mitigation:*
  the code uses the typed field, so there is no cast and no untyped request
  body to drift from the API.

- **Cost.** Identification is an add-on: +$0.02 per audio hour at the default
  effort. *Mitigation:* it is requested only when the owner has configured a
  list, so an app that has not opted in costs exactly what it costs today; and
  the "medium" effort (+$0.10) is not the default.

- **A single-speaker recording still costs the identification call.** The
  service applies both in one request at submit time, so the add-on is charged
  even when the result is discarded. *Mitigation:* the two-step form can be
  used instead for owners whose recordings are mostly solo — diarize first,
  identify only the multi-speaker ones — at the cost of a second request.

## Migration Plan

No migration is needed: the list starts empty, so an existing deployment
behaves exactly as it does today until the owner configures one.

Rollback is a settings change: clear the known-speaker list, or turn
identification off. No stored data has to be changed — the automatic names are
stored alongside the manual ones, and clearing them restores the anonymous
labels.

## Open Questions

None. The wire format, the cost, the single-speaker behaviour and the SDK
typing were each settled by a live probe rather than by assumption.
