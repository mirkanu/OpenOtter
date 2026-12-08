import { NextRequest, NextResponse } from "next/server";
import { getRecordingById, deleteRecording, updateSpeakerNames } from "@/lib/recording-store";
import { deleteFile } from "@/lib/vercel-blob";

export const dynamic = "force-dynamic";

// GET: Fetch individual recording by ID
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return NextResponse.json(
        { error: "Recording ID is required" },
        { status: 400 }
      );
    }

    // Synchronous better-sqlite3 call — no await
    const recording = getRecordingById(id);

    if (!recording) {
      return NextResponse.json(
        { error: "Recording not found" },
        { status: 404 }
      );
    }

    return NextResponse.json(recording, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to fetch recording:", error);

    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// PATCH: Update per-recording speaker name overrides
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return NextResponse.json(
        { error: "Recording ID is required" },
        { status: 400 }
      );
    }

    const body = await request.json();
    const speakerNames = body?.speaker_names;

    if (
      typeof speakerNames !== "object" ||
      speakerNames === null ||
      Array.isArray(speakerNames)
    ) {
      return NextResponse.json(
        { error: "speaker_names must be an object" },
        { status: 400 }
      );
    }

    for (const [key, value] of Object.entries(speakerNames)) {
      if (typeof key !== "string" || typeof value !== "string") {
        return NextResponse.json(
          { error: "speaker_names must map strings to strings" },
          { status: 400 }
        );
      }
    }

    // Synchronous better-sqlite3 call — no await
    const recording = getRecordingById(id);

    if (!recording) {
      return NextResponse.json(
        { error: "Recording not found" },
        { status: 404 }
      );
    }

    // Trim values; drop entries whose trimmed value is empty or equals the
    // original label.
    //
    // The exception is a speaker that has an AUTOMATIC name: there, the raw
    // label is the owner saying "this one stays anonymous", so it is kept.
    // Without it the owner could name a speaker but never un-name one, and
    // an automatic assignment would sit there for good.
    const automatic = recording.auto_speaker_names ?? {};
    const cleanedMap: Record<string, string> = {};
    for (const [original, value] of Object.entries(speakerNames as Record<string, string>)) {
      const trimmed = value.trim();
      if (trimmed === "") continue;
      if (trimmed === original && !automatic[original]) continue;
      cleanedMap[original] = trimmed;
    }

    updateSpeakerNames(id, cleanedMap);

    return NextResponse.json({ speaker_names: cleanedMap }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to update speaker names:", error);

    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// DELETE: Remove recording from database and delete local audio file
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return NextResponse.json(
        { error: "Recording ID is required" },
        { status: 400 }
      );
    }

    // Synchronous better-sqlite3 call — no await — get recording first for filepath
    const recording = getRecordingById(id);

    if (!recording) {
      return NextResponse.json(
        { error: "Recording not found" },
        { status: 404 }
      );
    }

    // Delete from database (synchronous — no await)
    const deleted = deleteRecording(id);

    if (deleted && recording.filepath) {
      // Delete local audio file — best-effort (continue even if file missing)
      try {
        await deleteFile(recording.filepath);
      } catch (fileError) {
        console.warn(
          `Failed to delete local file ${recording.filepath}:`,
          fileError
        );
        // Continue — database entry is removed; file cleanup is non-critical
      }
    }

    return NextResponse.json({ message: "Recording deleted" }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to delete recording:", error);

    return NextResponse.json({ error: message }, { status: 500 });
  }
}
