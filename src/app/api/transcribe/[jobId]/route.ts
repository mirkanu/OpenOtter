import { NextRequest, NextResponse } from "next/server";
import { getTranscriptionResult } from "@/lib/assemblyai";
import { saveRecording, updateTranscribedAt } from "@/lib/recording-store";
import { clearPendingJob } from "@/lib/pending-jobs";
import { sendTranscriptEmail } from "@/lib/email";
import { identifyRecordingSpeakers } from "@/lib/speaker-identification";
import type { TranscriptResult } from "@/lib/types";

// Disable caching for status endpoint
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const { jobId } = await params;

    if (!jobId) {
      return NextResponse.json(
        { error: "jobId is required" },
        { status: 400 }
      );
    }

    // Fetch transcription status from AssemblyAI
    const result = await getTranscriptionResult(jobId);

    // Save to database when transcription completes or errors.
    // filename and filepath are passed as query params from the client
    // (returned by POST /api/transcribe at submission time).
    // fileCreatedAt and recordedAt are forwarded from the upload response.
    let recordingId: string | undefined;
    if (result.status === "completed" || result.status === "error") {
      const { searchParams } = new URL(request.url);
      const filename = searchParams.get("filename");
      const filepath = searchParams.get("filepath");
      const fileCreatedAt = searchParams.get("fileCreatedAt") ?? undefined;
      const recordedAt = searchParams.get("recordedAt") ?? null;

      if (filename && filepath) {
        // Synchronous better-sqlite3 call — no await
        recordingId = saveRecording(
          result as TranscriptResult,
          filename,
          filepath,
          fileCreatedAt,
          recordedAt
        );

        // Set transcribed_at when status is 'completed' (not on error).
        // It reports whether the transcript JUST completed: a recording can
        // be observed more than once (uploads are content-addressed, so
        // re-uploading the same memo returns the existing row), and only a
        // first completion is a new transcript to deliver.
        if (result.status === "completed" && recordingId) {
          const justCompleted = updateTranscribedAt(
            recordingId,
            new Date().toISOString()
          );

          if (justCompleted) {
            // Name the speakers BEFORE the email is built, so the email
            // carries the names rather than the anonymous labels. The
            // identification is a no-op unless the owner has configured a
            // known-speaker list, and it is skipped for a single-speaker
            // recording, so neither case costs anything.
            try {
              await identifyRecordingSpeakers(recordingId);
            } catch (e) {
              console.warn(
                `[speakers] failed to identify speakers for ${recordingId}:`,
                e
              );
            }

            // Email the finished transcript to the owner. The send claims the
            // recording first, so the nightly reconcile pass — which can see
            // the same completion — cannot mail it twice. A failure here is
            // recorded on the recording and must never fail the poll: the
            // transcript is already saved.
            try {
              await sendTranscriptEmail(recordingId);
            } catch (e) {
              console.warn(
                `[email] failed to send transcript email for ${recordingId}:`,
                e
              );
            }
          }
        }

        // Primary path by which a fast-path job leaves the pending table
        // so the daily reconcile pass never calls AssemblyAI for it. Safe
        // even if no pending row was ever written (the DELETE is a no-op).
        clearPendingJob(jobId);
      }
    }

    return NextResponse.json(
      { ...result, ...(recordingId ? { recordingId } : {}) },
      { status: 200 }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Transcription status check failed:", error);

    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}
