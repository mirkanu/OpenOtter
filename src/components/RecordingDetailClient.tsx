"use client";

import { useState } from "react";
import { ExportButton } from "@/components/ExportButton";
import { IdentifySpeakersButton } from "@/components/IdentifySpeakersButton";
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
  //
  // This is the OWNER's map only. The names AssemblyAI assigned live in
  // recording.auto_speaker_names and are resolved against this one, so the
  // owner's name always wins and an automatic name is never turned into a
  // manual one by opening the control.
  const [speakerNames, setSpeakerNames] = useState<Record<string, string>>(
    recording.speaker_names ?? {}
  );

  // DB-value check, NOT a filesystem check. filepath non-null only tells us
  // the row remembers a path; audio_expired=1 is what tells us Pass 1 has
  // already unlinked the blob. We trust the cleanup route's existsSync gate
  // — if audio_expired is set, the file is verifiably gone, so an extra
  // stat() round-trip would be redundant.
  const audioExpired = recording.audio_expired === 1;
  const hasAudio = Boolean(recording.filepath) && !audioExpired;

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
        {/* Export button per D-13 — always reflects live speakerNames state.
            The automatic names ride along on the recording, so the export
            resolves the owner's name first and the assigned one second. */}
        <ExportButton recording={{ ...recording, speaker_names: speakerNames }} />
        {/* Name the speakers of a transcript that was already transcribed.
            The audio is not transcribed again and the transcript's text does
            not change. */}
        <IdentifySpeakersButton
          recordingId={recordingId}
          disabled={recording.status !== "completed"}
        />
        {/* Keep-longer pin button — disabled when audio is gone */}
        <KeepLongerButton
          recordingId={recordingId}
          pinnedUntil={recording.pinned_until ?? null}
          audioExpired={audioExpired}
        />
      </section>

      {/* Audio-removed placeholder sits above the transcript when retention
          cleanup has unlinked the file. Transcript below still fully renders. */}
      {audioExpired && (
        <div
          className="rounded-lg border border-muted bg-muted/20 p-4 text-sm text-muted-foreground"
          data-testid="audio-expired-placeholder"
        >
          Audio removed (transcript preserved).
        </div>
      )}

      {/* Synced transcript + audio player. We pass audioUrl="" when the audio
          is gone so SyncedTranscript skips the <AudioPlayer> render entirely
          — avoids a useless 404 request to /api/audio/{id} on every page load. */}
      {recording.utterances && recording.utterances.length > 0 ? (
        <SyncedTranscript
          recordingId={recordingId}
          audioUrl={hasAudio ? audioUrl : ""}
          utterances={recording.utterances}
          initialSpeakerNames={recording.speaker_names ?? {}}
          initialAutoSpeakerNames={recording.auto_speaker_names ?? {}}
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
