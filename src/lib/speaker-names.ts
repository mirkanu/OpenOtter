import type { RecordingMetadata } from "./types";

/**
 * How a speaker's displayed name is resolved.
 *
 * Two maps are involved and they are kept apart on purpose:
 *
 *   - the MANUAL map (speaker_names_json) holds names the owner typed. They
 *     are the owner's own data and they win over anything automatic.
 *   - the AUTOMATIC map (auto_speaker_names_json) holds the names AssemblyAI
 *     assigned to the diarisation labels.
 *
 * The effective name for a label is therefore:
 *
 *   manual[label] ?? automatic[label] ?? label
 *
 * The automatic map is never merged into the manual one. If it were, the next
 * automatic assignment would look like the owner's own correction and could
 * never update it.
 */

/** The names AssemblyAI assigned, keyed by diarisation label. */
export function automaticSpeakerNames(
  recording: Pick<RecordingMetadata, "auto_speaker_names">
): Record<string, string> {
  return recording.auto_speaker_names ?? {};
}

/** The names the owner typed, keyed by diarisation label. */
export function manualSpeakerNames(
  recording: Pick<RecordingMetadata, "speaker_names">
): Record<string, string> {
  return recording.speaker_names ?? {};
}

/**
 * The name a speaker is shown under: the owner's own name if there is one,
 * otherwise the name AssemblyAI assigned, otherwise the raw label.
 */
export function resolveSpeakerName(
  label: string,
  manual: Record<string, string>,
  automatic: Record<string, string>
): string {
  const own = manual[label]?.trim();
  if (own) return own;
  const assigned = automatic[label]?.trim();
  if (assigned) return assigned;
  return label;
}

/**
 * The effective names for every speaker of a recording.
 *
 * Only labels that actually carry a name are present in the result; a label
 * with neither a manual nor an automatic name is left out so the caller can
 * fall back to the label itself. A manual name that IS the label is left out
 * too — the caller falls back to the label, which is the same thing, and that
 * is how the owner takes an automatic name back.
 */
export function effectiveSpeakerNames(
  recording: Pick<RecordingMetadata, "speaker_names" | "auto_speaker_names">
): Record<string, string> {
  const manual = manualSpeakerNames(recording);
  const automatic = automaticSpeakerNames(recording);
  const result: Record<string, string> = {};

  for (const label of new Set([
    ...Object.keys(manual),
    ...Object.keys(automatic),
  ])) {
    const name = resolveSpeakerName(label, manual, automatic);
    if (name !== label) result[label] = name;
  }

  return result;
}
