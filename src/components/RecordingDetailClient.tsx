"use client";

import { useState } from "react";
import { ExportButton } from "@/components/ExportButton";
import { KeepLongerButton } from "@/components/KeepLongerButton";
import SyncedTranscript from "@/components/SyncedTranscript";
import type { RecordingMetadata } from "@/lib/types";

interface RecordingDetailClientProps {
  recording: RecordingMetadata;
  recordingId: string;
  audioUrl: string;
  recordedDisplay: string | null;
  transcribedDisplay: string | null;
  durationDisplay: string | null;
  speakerCountDisplay: string | null;
  confidenceDisplay: string | null;
}

export default function RecordingDetailClient({
  recording,
  recordingId,
  audioUrl,
  recordedDisplay,
  transcribedDisplay,
  durationDisplay,
  speakerCountDisplay,
  confidenceDisplay,
}: RecordingDetailClientProps) {
  // Single source of truth for speaker names — shared between ExportButton and
  // SyncedTranscript so a rename applied in the transcript is reflected in
  // Export immediately, without a page reload.
  const [speakerNames, setSpeakerNames] = useState<Record<string, string>>(
    recording.speaker_names ?? {}
  );

  return (
    <>
      {/* Metadata block per D-12 */}
      <section className="space-y-3">
        <h1 className="text-xl font-semibold leading-tight">
          {recording.filename.replace(/\.[^.]+$/, "")}
        </h1>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
          {recordedDisplay && <span>{recordedDisplay}</span>}
          {transcribedDisplay && <span>{transcribedDisplay}</span>}
          {durationDisplay && <span>{durationDisplay}</span>}
          {speakerCountDisplay && <span>{speakerCountDisplay}</span>}
          {confidenceDisplay && <span>{confidenceDisplay}</span>}
        </div>
        {/* Export button per D-13 — always reflects live speakerNames state */}
        <ExportButton recording={{ ...recording, speaker_names: speakerNames }} />
        {/* Keep-longer pin button — extends delete_after by 30 days per click */}
        <KeepLongerButton recordingId={recordingId} pinnedUntil={recording.pinned_until ?? null} />
      </section>

      {/* Synced transcript + audio player */}
      {recording.utterances && recording.utterances.length > 0 ? (
        <SyncedTranscript
          recordingId={recordingId}
          audioUrl={audioUrl}
          utterances={recording.utterances}
          initialSpeakerNames={recording.speaker_names ?? {}}
          onRenamed={setSpeakerNames}
        />
      ) : (
        <div className="rounded-lg border border-muted bg-muted/20 p-4 text-sm text-muted-foreground">
          This recording does not have a transcript yet.
        </div>
      )}
    </>
  );
}
