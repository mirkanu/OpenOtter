import { getDatabase } from "./database";

/**
 * Plain (non-secret) settings the owner can change from the settings screen.
 *
 * These live in the `settings` key/value table and are NOT encrypted: they
 * are values the owner has to be able to read back and edit in the form.
 * Credentials do not belong here — they live in `src/lib/secrets.ts`.
 */

export const NOTIFICATION_EMAIL_KEY = "notification_email";

/**
 * The known-speaker list, the mode (names or roles) and the enable flag.
 *
 * These are plain preferences, stored in the same `settings` table as the
 * notification address — NOT in the encrypted credential store. They are not
 * secrets: the owner has to be able to read them back and edit them in the
 * settings form.
 */
export const KNOWN_SPEAKERS_KEY = "known_speakers";
export const SPEAKER_IDENTIFICATION_MODE_KEY = "speaker_identification_mode";
export const SPEAKER_IDENTIFICATION_ENABLED_KEY = "speaker_identification_enabled";

/** Whether the known-speaker list holds names or roles. */
export type SpeakerIdentificationMode = "name" | "role";

function readSetting(key: string): string | null {
  const db = getDatabase();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(key) as { value: string } | undefined;
  const value = row?.value?.trim();
  return value ? value : null;
}

function writeSetting(key: string, value: string): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value, updated_at = datetime('now')`
  ).run(key, value);
}

/**
 * The people the owner expects to hear, in the order they entered them.
 * An empty list means "nobody has been declared" — the feature is off.
 */
export function getKnownSpeakers(): string[] {
  const raw = readSetting(KNOWN_SPEAKERS_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  } catch {
    // A corrupt value is treated as an empty list rather than crashing the
    // settings screen — the owner can always re-enter it.
    return [];
  }
}

/** Stores the known-speaker list, dropping blank entries. */
export function setKnownSpeakers(values: string[]): void {
  const cleaned = values.map((v) => v.trim()).filter((v) => v !== "");
  if (cleaned.length === 0) {
    clearKnownSpeakers();
    return;
  }
  writeSetting(KNOWN_SPEAKERS_KEY, JSON.stringify(cleaned));
}

/**
 * Removes the known-speaker list and turns identification off.
 *
 * Both, not just the list: a cleared list is the owner's way of saying "stop
 * identifying speakers", and leaving the flag on would report the feature as
 * enabled with nothing to identify against.
 */
export function clearKnownSpeakers(): void {
  writeSetting(KNOWN_SPEAKERS_KEY, JSON.stringify([]));
  writeSetting(SPEAKER_IDENTIFICATION_ENABLED_KEY, "0");
}

/** Whether the list holds names or roles. Defaults to names. */
export function getSpeakerIdentificationMode(): SpeakerIdentificationMode {
  return readSetting(SPEAKER_IDENTIFICATION_MODE_KEY) === "role" ? "role" : "name";
}

/** Stores whether the list holds names or roles. */
export function setSpeakerIdentificationMode(mode: SpeakerIdentificationMode): void {
  writeSetting(SPEAKER_IDENTIFICATION_MODE_KEY, mode);
}

/** Whether the owner has switched identification on. */
export function isSpeakerIdentificationEnabled(): boolean {
  return readSetting(SPEAKER_IDENTIFICATION_ENABLED_KEY) === "1";
}

/** Switches identification on or off. */
export function setSpeakerIdentificationEnabled(enabled: boolean): void {
  writeSetting(SPEAKER_IDENTIFICATION_ENABLED_KEY, enabled ? "1" : "0");
}

export interface SpeakerIdentificationState {
  /** The declared people, in the order the owner entered them. */
  knownSpeakers: string[];
  /** Whether the list holds names or roles. */
  mode: SpeakerIdentificationMode;
  /** Whether the owner has switched identification on. */
  enabled: boolean;
  /**
   * Whether identification will actually run: the feature is on AND there is
   * a list to identify against. This is what the app asks before spending
   * money on the add-on.
   */
  active: boolean;
}

/** The whole known-speaker configuration, as the app reads it. */
export function getSpeakerIdentificationState(): SpeakerIdentificationState {
  const knownSpeakers = getKnownSpeakers();
  const enabled = isSpeakerIdentificationEnabled();
  return {
    knownSpeakers,
    mode: getSpeakerIdentificationMode(),
    enabled,
    active: enabled && knownSpeakers.length > 0,
  };
}

/** The stored target address, or null when the owner has not set one. */
export function getNotificationEmail(): string | null {
  return readSetting(NOTIFICATION_EMAIL_KEY);
}

/** Stores the target address. The caller validates it first. */
export function setNotificationEmail(value: string): void {
  writeSetting(NOTIFICATION_EMAIL_KEY, value.trim());
}
