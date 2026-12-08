import { getAssemblyAIClient, identifySpeakers } from "./assemblyai";
import { getRecordingById, updateAssemblyAITranscriptId, updateAutoSpeakerNames } from "./recording-store";
import { getSpeakerIdentificationState } from "./settings";
import type { RecordingMetadata, TranscriptUtterance } from "./types";

/**
 * Naming a recording's speakers.
 *
 * One module owns the whole decision: whether to ask, what to send, and where
 * the answer goes. The two completion paths (the client poll and the nightly
 * reconcile) call the same function, so they cannot drift apart.
 *
 * The order of the checks is deliberate — the cheapest and most decisive
 * first, so a recording that will not be named never costs anything:
 *
 *   1. Is the owner asking for identification at all? (a list is configured)
 *   2. Does the transcript have more than one speaker? (a lone voice has
 *      nothing to disambiguate, and the add-on is not paid for)
 *   3. Only then is AssemblyAI asked.
 *
 * The result is keyed by the transcript's own diarisation labels, so it
 * composes with the owner's manual names without any translation, and it is
 * stored in its own column so it can never overwrite a manual correction.
 */

export const IDENTIFICATION_DISABLED_REASON =
  "Speaker identification is off — no known-speaker list is configured.";

export const SINGLE_SPEAKER_REASON =
  "This recording has one speaker, so there is nothing to identify.";

export const NO_TRANSCRIPT_REASON =
  "This recording's AssemblyAI transcript could not be found.";

/**
 * How many pages of transcripts are walked for one day.
 *
 * A page holds 100 transcripts. Ten pages is a thousand transcripts on one
 * day, which is far beyond any plausible day, and it bounds the number of
 * API calls the recovery makes.
 */
const MAX_LIST_PAGES = 10;

export type IdentificationStatus =
  | "named"
  | "disabled"
  | "single-speaker"
  | "no-transcript"
  | "failed";

export interface IdentificationResult {
  status: IdentificationStatus;
  /** The names that were assigned, keyed by diarisation label. */
  names?: Record<string, string>;
  /** Why nothing was assigned, when nothing was. */
  reason?: string;
  /** The transcript the identification ran against, when it ran. */
  transcriptId?: string;
}

/**
 * The distinct diarisation labels in a set of utterances.
 *
 * A recording with one label is a recording with one voice. There is nothing
 * for the model to infer from, and the worst outcome is a lone voice being
 * given somebody else's name — which would then overwrite the owner's own
 * manual naming. So the check is made before the call, not after it.
 */
export function distinctSpeakerLabels(
  utterances: TranscriptUtterance[] | undefined
): string[] {
  const labels = new Set<string>();
  for (const utterance of utterances ?? []) {
    labels.add(utterance.speaker);
  }
  return [...labels];
}

/**
 * The exact fingerprint of an utterance array.
 *
 * The app stores exactly these five fields of each utterance, in this order,
 * so the fingerprint of a stored recording is comparable with the fingerprint
 * of a transcript fetched from AssemblyAI. It is what recovers the transcript
 * id of a recording that was transcribed before the app stored it.
 */
export function utteranceFingerprint(
  utterances: TranscriptUtterance[] | null | undefined
): string {
  return JSON.stringify(
    (utterances ?? []).map((u) => [
      u.speaker,
      u.text,
      u.start,
      u.end,
      u.confidence,
    ])
  );
}

/**
 * The dates a recording's transcript could have been created on.
 *
 * The transcript is created when the recording is transcribed, which is on or
 * around the day the recording was made. Two days either side covers a
 * recording filed late, or one transcribed across midnight.
 *
 * Every date the row knows about is used — the day it was recorded, the day
 * the file was created, and the day the row was written — because a row can
 * carry one of them and not the others, and the transcript's day is only ever
 * near one of them.
 */
function candidateDates(recording: RecordingMetadata): string[] {
  const sources = [
    recording.recorded_at,
    recording.file_created_at,
    recording.created_at,
  ];

  const dates = new Set<string>();
  for (const raw of sources) {
    if (!raw) continue;
    const base = new Date(raw);
    if (Number.isNaN(base.getTime())) continue;

    for (const offset of [0, 1, -1, 2, -2]) {
      const day = new Date(base.getTime());
      day.setUTCDate(day.getUTCDate() + offset);
      dates.add(day.toISOString().slice(0, 10));
    }
  }

  return [...dates];
}

/**
 * The transcript ids AssemblyAI created on a given day, with the moment each
 * was created.
 *
 * The list is sorted NEWEST first, so `next_url` walks towards newer
 * transcripts and `prev_url` walks towards older ones. A day is enumerated by
 * following `prev_url`: the first page holds the newest transcripts of that
 * day, and the pages after it hold the rest.
 *
 * The walk stops if a page's URL stops carrying the `created_on` filter —
 * without the filter the pages would walk the whole account instead of the
 * one day, and the account holds far more transcripts than the app's
 * recordings.
 */
async function listTranscriptIdsOn(
  client: ReturnType<typeof getAssemblyAIClient>,
  date: string
): Promise<Map<string, number | null>> {
  const ids = new Map<string, number | null>();
  let url: string | null = `https://api.assemblyai.com/v2/transcript?created_on=${date}&limit=100`;

  for (let page = 0; page < MAX_LIST_PAGES && url; page++) {
    let listing;
    try {
      listing = await client.transcripts.list(url);
    } catch {
      // A page that cannot be listed ends the walk for this day.
      break;
    }

    for (const transcript of listing.transcripts ?? []) {
      const created = transcript.created
        ? new Date(transcript.created).getTime()
        : null;
      ids.set(
        transcript.id,
        created !== null && !Number.isNaN(created) ? created : null
      );
    }

    const prev = listing.page_details?.prev_url;
    url = prev && prev.includes(`created_on=${date}`) ? prev : null;
  }

  return ids;
}

/**
 * The moment a recording was made, as a timestamp.
 *
 * It is the date the recording is matched against: the transcript was
 * created at about the time the recording was made.
 */
function referenceTime(recording: RecordingMetadata): number | null {
  const raw = recording.recorded_at ?? recording.file_created_at ?? recording.created_at;
  if (!raw) return null;
  const time = new Date(raw).getTime();
  return Number.isNaN(time) ? null : time;
}

/**
 * Recovers the AssemblyAI transcript id of a recording that was transcribed
 * before the app stored one.
 *
 * The account holds many transcripts that are not this app's recordings, so
 * the candidate set is enumerated by the day the recording was made and then
 * narrowed by the exact fingerprint of the stored utterances. A fallback
 * compares the duration and the first passage, which is weaker but still
 * identifies a transcript when the stored utterance array is empty.
 *
 * It reads no audio file, so a recording whose audio has expired is named
 * from its transcript alone.
 */
export async function findTranscriptId(
  recording: RecordingMetadata
): Promise<string | null> {
  const client = getAssemblyAIClient();
  const want = utteranceFingerprint(recording.utterances);
  const firstText = recording.utterances?.[0]?.text ?? null;
  const reference = referenceTime(recording);

  const candidateIds = new Map<string, number | null>();
  for (const date of candidateDates(recording)) {
    for (const [id, created] of await listTranscriptIdsOn(client, date)) {
      if (!candidateIds.has(id)) candidateIds.set(id, created);
    }
  }

  const matches: Array<{ id: string; created: number | null }> = [];
  const fallbackMatches: string[] = [];

  for (const [id, listedCreated] of candidateIds) {
    let transcript;
    try {
      transcript = await client.transcripts.get(id);
    } catch {
      continue;
    }

    if (utteranceFingerprint(transcript.utterances) === want) {
      matches.push({ id, created: listedCreated });
      continue;
    }

    // Fallback: the same duration and the same first passage. Weaker than the
    // fingerprint, so it is only used when no exact match was found.
    if (
      firstText !== null &&
      transcript.utterances?.length &&
      transcript.utterances[0].text === firstText &&
      transcript.audio_duration === recording.audio_duration
    ) {
      fallbackMatches.push(id);
    }
  }

  if (matches.length === 1) return matches[0].id;
  if (matches.length === 0 && fallbackMatches.length === 1) {
    return fallbackMatches[0];
  }

  // More than one transcript carries the same recording — the same audio was
  // transcribed twice. The one created closest to the recording is the right
  // one, so the match is decided rather than left ambiguous.
  if (matches.length > 1 && reference !== null) {
    const dated = matches.filter((m) => m.created !== null);
    if (dated.length > 0) {
      dated.sort(
        (a, b) =>
          Math.abs((a.created as number) - reference) -
          Math.abs((b.created as number) - reference)
      );
      return dated[0].id;
    }
  }

  return null;
}

/**
 * The AssemblyAI transcript id for a recording: the stored one when it has
 * it, otherwise the one recovered by matching its utterances.
 */
export async function resolveTranscriptId(
  recording: RecordingMetadata
): Promise<string | null> {
  if (recording.assemblyai_transcript_id) {
    return recording.assemblyai_transcript_id;
  }
  const recovered = await findTranscriptId(recording);
  if (recovered) {
    // Store it, so the next naming of this recording does not have to look
    // for it again.
    updateAssemblyAITranscriptId(recording.id, recovered);
  }
  return recovered;
}

/**
 * Names the speakers of a recording, if the owner has asked for it.
 *
 * The checks run in the order that spends nothing: an owner with no list, or
 * a recording with one voice, never reaches the paid call.
 */
export async function identifyRecordingSpeakers(
  recordingId: string
): Promise<IdentificationResult> {
  const recording = getRecordingById(recordingId);
  if (!recording) {
    return { status: "failed", reason: "Recording not found" };
  }

  const state = getSpeakerIdentificationState();
  if (!state.active) {
    return { status: "disabled", reason: IDENTIFICATION_DISABLED_REASON };
  }

  const labels = distinctSpeakerLabels(recording.utterances);
  if (labels.length <= 1) {
    return { status: "single-speaker", reason: SINGLE_SPEAKER_REASON };
  }

  let transcriptId: string | null;
  try {
    transcriptId = await resolveTranscriptId(recording);
  } catch (e) {
    return {
      status: "failed",
      reason: e instanceof Error ? e.message : "Unknown error",
    };
  }

  if (!transcriptId) {
    return { status: "no-transcript", reason: NO_TRANSCRIPT_REASON };
  }

  let mapping: Record<string, string>;
  try {
    mapping = await identifySpeakers(transcriptId, {
      knownValues: state.knownSpeakers,
      speakerType: state.mode,
    });
  } catch (e) {
    // A failure here leaves the recording exactly as it was — named by the
    // owner, or anonymous. It never fails the completion of a transcript.
    return {
      status: "failed",
      reason: e instanceof Error ? e.message : "Unknown error",
      transcriptId,
    };
  }

  // A speaker the model could not name maps to its own label. Those entries
  // carry no name, so they are not stored: the speaker keeps its anonymous
  // label, which is what the owner would see anyway.
  const names: Record<string, string> = {};
  for (const [label, name] of Object.entries(mapping)) {
    const trimmed = name?.trim();
    if (trimmed && trimmed !== label) names[label] = trimmed;
  }

  updateAutoSpeakerNames(recording.id, names);

  return { status: "named", names, transcriptId };
}
