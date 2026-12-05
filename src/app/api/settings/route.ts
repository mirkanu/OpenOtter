import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDatabase } from "@/lib/database";
import { isSecretStorageReady, listSecretState } from "@/lib/secrets";

export const dynamic = "force-dynamic";

// GET /api/settings — returns the current default_retention_days plus the
// masked state of every eligible credential. A credential VALUE never leaves
// the server: only whether it is set and a non-reversible fingerprint.
export async function GET() {
  const db = getDatabase();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'default_retention_days'")
    .get() as { value: string } | undefined;
  return NextResponse.json({
    default_retention_days: parseInt(row?.value ?? "7", 10),
    secret_storage_ready: isSecretStorageReady(),
    secrets: listSecretState(),
  });
}

const PutSchema = z.object({
  default_retention_days: z.number().int().min(1).max(365),
});

// PUT /api/settings — updates default_retention_days, validated 1..365.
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
  db.prepare(
    `INSERT INTO settings (key, value, updated_at)
       VALUES ('default_retention_days', ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(String(parsed.data.default_retention_days));

  return NextResponse.json({
    ok: true,
    default_retention_days: parsed.data.default_retention_days,
  });
}
