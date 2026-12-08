import { NextResponse } from "next/server";
import { getRecordingById } from "@/lib/recording-store";
import { identifyRecordingSpeakers } from "@/lib/speaker-identification";

export const dynamic = "force-dynamic";

/**
 * POST /api/recordings/[id]/identify-speakers — name the speakers of a
 * transcript that was ALREADY transcribed.
 *
 * Nothing is transcribed again: the recording's stored transcript is named in
 * place, and its text and its diarisation labels are untouched. A recording
 * whose audio has expired is named from its transcript alone, so the audio
 * file is never read.
 *
 * This is the endpoint that names the recordings that predate the app
 * storing its AssemblyAI transcript id: the id is recovered by matching the
 * stored utterances against the account's transcripts.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id) {
      return NextResponse.json({ error: "Recording ID is required" }, { status: 400 });
    }

    const recording = getRecordingById(id);
    if (!recording) {
      return NextResponse.json({ error: "Recording not found" }, { status: 404 });
    }

    if (recording.status !== "completed") {
      return NextResponse.json(
        { error: "This recording has no transcript to name" },
        { status: 409 }
      );
    }

    const result = await identifyRecordingSpeakers(id);

    if (result.status === "failed") {
      return NextResponse.json(
        { error: result.reason ?? "Speaker identification failed" },
        { status: 502 }
      );
    }

    return NextResponse.json(
      {
        status: result.status,
        names: result.names ?? {},
        reason: result.reason,
        transcript_id: result.transcriptId,
        // The recording after the naming, so the caller can render it
        // without a second request.
        recording: getRecordingById(id),
      },
      { status: 200 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to identify speakers:", error);

    return NextResponse.json({ error: message }, { status: 500 });
  }
}
