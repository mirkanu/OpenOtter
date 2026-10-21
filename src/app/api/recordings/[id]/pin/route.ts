import { NextRequest, NextResponse } from "next/server";
import { getDatabase } from "@/lib/database";

export const dynamic = "force-dynamic";

// POST /api/recordings/[id]/pin — keep this recording for at least 30 more
// days. On every click:
//   - sets pinned = 1
//   - writes pinned_until = now + 30 days (so the UI can read it back and
//     auto-disable once the pin expires)
//   - refreshes kept_at = now (operator sees when the user last asked)
//   - ensures delete_after is at least now+30 days (never shrinks a row
//     already kept further out)
// delete_after's CASE is monotonic — repeat clicks at any cadence land at
// now+30 days, never earlier.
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
           pinned_until = datetime('now', '+30 days'),
           kept_at = datetime('now'),
           delete_after = CASE
             WHEN delete_after IS NULL
               OR delete_after < datetime('now', '+30 days')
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
