import { NextRequest, NextResponse } from "next/server";
import { getDatabase } from "@/lib/database";

export const dynamic = "force-dynamic";

// POST /api/recordings/[id]/pin — keep this recording for at least 30 more
// days. Sets pinned=1 and ensures delete_after is at least now+30 days.
// Does NOT shrink an already-further delete_after so re-pinning is a no-op
// for the cutoff (but does refresh kept_at so the operator can see when
// the user last asked to keep it).
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!id) {
    return NextResponse.json({ error: "Recording id is required" }, { status: 400 });
  }

  const db = getDatabase();
  const info = db
    .prepare(
      `UPDATE recordings
       SET pinned = 1,
           kept_at = datetime('now'),
           delete_after = CASE
             WHEN delete_after IS NULL OR delete_after < datetime('now', '+30 days')
               THEN datetime('now', '+30 days')
             ELSE delete_after
           END,
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(id);

  if (info.changes === 0) {
    return NextResponse.json({ error: "Recording not found" }, { status: 404 });
  }

  return NextResponse.json({ ok: true, id });
}
