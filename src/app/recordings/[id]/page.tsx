import { notFound } from "next/navigation";
import RecordingDetailClient from "@/components/RecordingDetailClient";
import { formatDuration, formatDate } from "@/lib/utils";
import type { RecordingMetadata } from "@/lib/types";
import { getRecordingById } from "@/lib/recording-store";

interface PageProps {
  params: Promise<{ id: string }>;
}

export default async function RecordingDetailPage({ params }: PageProps) {
  const { id } = await params; // Next.js 15: params is a Promise

  let recording: RecordingMetadata | null = null;
  let error: string | null = null;

  try {
    recording = getRecordingById(id);
  } catch (err) {
    error = err instanceof Error ? err.message : "Unknown error";
  }

  if (!recording && !error) {
    notFound();
  }

  if (error || !recording) {
    return (
      <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 text-sm text-destructive">
        Could not load recording. Refresh the page to try again.
      </div>
    );
  }

  // Date display per D-10
  const recordedDisplay = recording.recorded_at
    ? `Recorded ${formatDate(recording.recorded_at)}`
    : recording.file_created_at
    ? `Recorded ${formatDate(recording.file_created_at)} (file date)`
    : null;

  const transcribedDisplay = recording.transcribed_at
    ? `Transcribed ${formatDate(recording.transcribed_at)}`
    : null;

  // Confidence: show as percentage if >= 50%, omit otherwise
  const confidenceDisplay =
    recording.confidence != null && recording.confidence >= 0.5
      ? `${Math.round(recording.confidence * 100)}% confidence`
      : null;

  // Proxy URL for audio playback
  const audioUrl = `/api/audio/${id}`;

  const durationDisplay =
    recording.audio_duration != null
      ? formatDuration(recording.audio_duration)
      : null;

  const speakerCountDisplay =
    recording.speaker_count != null && recording.speaker_count > 0
      ? `${recording.speaker_count} ${
          recording.speaker_count === 1 ? "speaker" : "speakers"
        }`
      : null;

  return (
    <div className="py-2 space-y-6">
      <RecordingDetailClient
        recording={recording}
        recordingId={id}
        audioUrl={audioUrl}
        recordedDisplay={recordedDisplay}
        transcribedDisplay={transcribedDisplay}
        durationDisplay={durationDisplay}
        speakerCountDisplay={speakerCountDisplay}
        confidenceDisplay={confidenceDisplay}
      />
    </div>
  );
}
