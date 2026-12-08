import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDatabase } from "@/lib/database";
import { isSecretStorageReady, listSecretState } from "@/lib/secrets";
import {
  clearKnownSpeakers,
  getNotificationEmail,
  getSpeakerIdentificationState,
  setKnownSpeakers,
  setNotificationEmail,
  setSpeakerIdentificationEnabled,
  setSpeakerIdentificationMode,
} from "@/lib/settings";
import { resolveNotificationEmail } from "@/lib/email";

export const dynamic = "force-dynamic";

// GET /api/settings — returns the current default_retention_days plus the
// masked state of every eligible credential. A credential VALUE never leaves
// the server: only whether it is set and a non-reversible fingerprint.
export async function GET() {
  const db = getDatabase();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'default_retention_days'")
    .get() as { value: string } | undefined;
  const speakers = getSpeakerIdentificationState();
  return NextResponse.json({
    default_retention_days: parseInt(row?.value ?? "7", 10),
    // The stored target address, and the one that will actually be used
    // (the stored value wins; NOTIFICATION_EMAIL is the fallback).
    notification_email: getNotificationEmail(),
    notification_email_effective: resolveNotificationEmail(),
    // The known-speaker list is a PREFERENCE, not a credential: it is
    // stored in the settings table in plain text and is listed here, not
    // among the secrets.
    known_speakers: speakers.knownSpeakers,
    speaker_identification_mode: speakers.mode,
    speaker_identification_enabled: speakers.enabled,
    // Whether identification will actually run: on AND a list to identify
    // against.
    speaker_identification_active: speakers.active,
    secret_storage_ready: isSecretStorageReady(),
    secrets: listSecretState(),
  });
}

const PutSchema = z
  .object({
    default_retention_days: z.number().int().min(1).max(365).optional(),
    // An empty string is NOT a way to clear the address — it is rejected,
    // and the stored value is left untouched.
    notification_email: z.string().trim().email("Enter a valid email address").optional(),
    // The known-speaker list. An empty array CLEARS the list and turns
    // identification off.
    known_speakers: z.array(z.string().trim().min(1, "A name cannot be empty")).max(100).optional(),
    // Whether the list holds names or roles.
    speaker_identification_mode: z.enum(["name", "role"]).optional(),
    // Whether identification runs at all.
    speaker_identification_enabled: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.default_retention_days !== undefined ||
      data.notification_email !== undefined ||
      data.known_speakers !== undefined ||
      data.speaker_identification_mode !== undefined ||
      data.speaker_identification_enabled !== undefined,
    { message: "Nothing to update" }
  );

// PUT /api/settings — updates default_retention_days (validated 1..365),
// notification_email (validated as an email address), and the known-speaker
// configuration. Any of them may be sent alone; a value that is not present
// is left untouched.
// UPSERT so the migration's seed row is updated (not duplicated).
export async function PUT(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = PutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid input" },
      { status: 400 }
    );
  }

  const db = getDatabase();
  if (parsed.data.default_retention_days !== undefined) {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at)
         VALUES ('default_retention_days', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    ).run(String(parsed.data.default_retention_days));
  }

  if (parsed.data.notification_email !== undefined) {
    setNotificationEmail(parsed.data.notification_email);
  }

  if (parsed.data.known_speakers !== undefined) {
    if (parsed.data.known_speakers.length === 0) {
      // Clearing the list also turns identification off, so the app reports
      // the feature as off rather than as on with nothing to work from.
      clearKnownSpeakers();
    } else {
      setKnownSpeakers(parsed.data.known_speakers);
    }
  }

  if (parsed.data.speaker_identification_mode !== undefined) {
    setSpeakerIdentificationMode(parsed.data.speaker_identification_mode);
  }

  if (parsed.data.speaker_identification_enabled !== undefined) {
    setSpeakerIdentificationEnabled(parsed.data.speaker_identification_enabled);
  }

  const retentionRow = db
    .prepare("SELECT value FROM settings WHERE key = 'default_retention_days'")
    .get() as { value: string } | undefined;
  const speakers = getSpeakerIdentificationState();

  return NextResponse.json({
    ok: true,
    default_retention_days: parseInt(retentionRow?.value ?? "7", 10),
    notification_email: getNotificationEmail(),
    notification_email_effective: resolveNotificationEmail(),
    known_speakers: speakers.knownSpeakers,
    speaker_identification_mode: speakers.mode,
    speaker_identification_enabled: speakers.enabled,
    speaker_identification_active: speakers.active,
  });
}
