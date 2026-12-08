"use client";

import { useState, useRef, useMemo } from 'react';
import AudioPlayer, { type AudioPlayerRef } from './AudioPlayer';
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { TranscriptUtterance } from '@/lib/types';

interface SyncedTranscriptProps {
  recordingId: string;
  // Empty string when the audio file is gone (audio_expired=1). The audio
  // player is skipped in that case so the transcript remains usable and we
  // do not emit a 404 audio request to /api/audio/{id}.
  audioUrl: string; // proxy URL, e.g. /api/audio/{id} — pass "" if expired
  utterances: TranscriptUtterance[];
  initialSpeakerNames: Record<string, string>;
  // The names AssemblyAI assigned, keyed by the diarisation label. They are
  // shown when the owner has not typed a name of their own, and they are NOT
  // written into the owner's map by pressing Apply.
  initialAutoSpeakerNames?: Record<string, string>;
  onRenamed?: (names: Record<string, string>) => void;
}

function formatTime(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

// Returns a hex color for use as inline style on Badge
function getSpeakerColor(speaker: string): string {
  const colors = [
    "#6366f1", // indigo
    "#10b981", // emerald
    "#f59e0b", // amber
    "#f43f5e", // rose
    "#06b6d4", // cyan
    "#8b5cf6", // violet
    "#ec4899", // pink
    "#14b8a6", // teal
    "#f97316", // orange
    "#84cc16", // lime
  ];
  const numericPart = speaker.replace(/\D/g, "");
  const index = numericPart
    ? parseInt(numericPart) - 1
    : speaker.split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % colors.length;
  return colors[Math.abs(index) % colors.length] || colors[0];
}

export default function SyncedTranscript({ recordingId, audioUrl, utterances, initialSpeakerNames, initialAutoSpeakerNames, onRenamed }: SyncedTranscriptProps) {
  const audioPlayerRef = useRef<AudioPlayerRef>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const lastUpdateTime = useRef<number>(0);
  // The owner's own names, and the names AssemblyAI assigned. They are kept
  // apart: the owner's win, and pressing Apply never turns an automatic name
  // into a manual correction.
  const [speakerNames, setSpeakerNames] = useState<Record<string, string>>(initialSpeakerNames);
  const [autoSpeakerNames] = useState<Record<string, string>>(initialAutoSpeakerNames ?? {});
  const [drafts, setDrafts] = useState<Record<string, string>>(() => ({
    ...(initialAutoSpeakerNames ?? {}),
    ...initialSpeakerNames,
  }));
  // The speakers whose field the owner actually typed in. A field the owner
  // never touched is not an edit, even when what it reads happens to differ
  // from what the owner's map holds.
  const [edited, setEdited] = useState<Set<string>>(() => new Set());
  const [isSaving, setIsSaving] = useState(false);

  // The name a speaker is shown under: the owner's own name if there is one,
  // otherwise the name AssemblyAI assigned, otherwise the raw label.
  const displayName = (s: string) => {
    const own = speakerNames[s]?.trim();
    if (own) return own;
    const assigned = autoSpeakerNames[s]?.trim();
    if (assigned) return assigned;
    return s;
  };

  // Ordered list of unique original speaker labels, first-appearance order
  const speakers = useMemo(() => {
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const u of utterances) {
      if (!seen.has(u.speaker)) {
        seen.add(u.speaker);
        ordered.push(u.speaker);
      }
    }
    return ordered;
  }, [utterances]);

  const applyRenames = async () => {
    const previous = speakerNames;
    // The owner's map starts from what is already there, so a name the owner
    // typed is not lost by pressing Apply on an unrelated speaker.
    const next: Record<string, string> = { ...speakerNames };

    for (const speaker of speakers) {
      // A field the owner never typed in is not an edit: the owner's own
      // entry for that speaker is left exactly as it is.
      if (!edited.has(speaker)) continue;

      const trimmed = (drafts[speaker] ?? speaker).trim();

      if (trimmed === "") {
        // The owner cleared the field — the speaker goes back to whatever the
        // automatic assignment says, or to the raw label.
        delete next[speaker];
        continue;
      }

      if (trimmed === speaker) {
        // The owner typed the raw label back. When the speaker has an
        // automatic name, that is the owner saying "this one stays
        // anonymous", so it is kept as an explicit override — otherwise an
        // automatic assignment could never be taken back. Without an
        // automatic name there is nothing to override, so the entry is
        // dropped as before.
        if (autoSpeakerNames[speaker]) {
          next[speaker] = speaker;
        } else {
          delete next[speaker];
        }
        continue;
      }

      next[speaker] = trimmed;
    }

    setIsSaving(true);
    setSpeakerNames(next);

    try {
      const res = await fetch(`/api/recordings/${recordingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ speaker_names: next }),
      });

      if (!res.ok) {
        setSpeakerNames(previous);
        toast.error("Rename failed");
        return;
      }

      onRenamed?.(next);
      toast.success("Speakers updated");
    } catch {
      setSpeakerNames(previous);
      toast.error("Rename failed");
    } finally {
      setIsSaving(false);
    }
  };

  const handleTimeUpdate = (time: number) => {
    const now = Date.now();
    // Throttle updates to 100ms minimum to prevent excessive re-renders
    if (now - lastUpdateTime.current < 100) return;
    lastUpdateTime.current = now;
    setCurrentTime(time);
  };

  const handleClickUtterance = (startTime: number) => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.seekTo(startTime);
      const audioElement = document.querySelector('audio');
      if (audioElement) {
        audioElement.play();
      }
    }
  };

  // Memoize current utterance calculation
  const currentUtterance = useMemo(() => {
    return utterances.find(
      u => currentTime >= u.start && currentTime <= u.end
    );
  }, [currentTime, utterances]);

  if (utterances.length === 0) {
    return (
      <div className="text-center py-12">
        <p className="text-muted-foreground">No transcript available</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* AudioPlayer is conditionally rendered so the transcript remains
          usable for recordings whose audio file was deleted by retention
          cleanup (audio_expired=1). When audioUrl is empty we do not mount
          an <audio> element pointing at /api/audio/{id} — that would emit
          a 404 and a browser console error on every detail page load. */}
      {audioUrl && (
        <AudioPlayer
          ref={audioPlayerRef}
          audioUrl={audioUrl}
          onTimeUpdate={handleTimeUpdate}
        />
      )}

      <div className="space-y-3 rounded-lg border p-3">
        <h3 className="text-sm font-medium">Speakers</h3>
        <div className="space-y-2">
          {speakers.map((speaker) => {
            const speakerColor = getSpeakerColor(speaker);
            return (
              <div key={speaker} className="flex items-center gap-2">
                <span
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: speakerColor }}
                  aria-hidden="true"
                />
                <span className="w-20 shrink-0 text-xs text-muted-foreground">
                  {speaker}
                </span>
                <input
                  type="text"
                  value={drafts[speaker] ?? speaker}
                  onChange={(e) => {
                    setDrafts((prev) => ({ ...prev, [speaker]: e.target.value }));
                    // Remember that this field was touched: a field the owner
                    // never typed in is not an edit, even when what it reads
                    // differs from what the owner's map holds.
                    setEdited((prev) => {
                      if (prev.has(speaker)) return prev;
                      const next = new Set(prev);
                      next.add(speaker);
                      return next;
                    });
                  }}
                  className="block w-full min-w-0 rounded-md border border-input bg-background px-2 text-base"
                  style={{ minHeight: "2.25rem" }}
                />
              </div>
            );
          })}
        </div>
        <button
          type="button"
          onClick={applyRenames}
          disabled={isSaving}
          className="inline-flex items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-50"
          style={{ minHeight: "2.25rem" }}
        >
          {isSaving ? "Applying..." : "Apply"}
        </button>
      </div>

      <div className="space-y-3">
        {utterances.map((utterance, index) => {
          const isActive = currentUtterance === utterance;
          const speakerColor = getSpeakerColor(utterance.speaker);

          return (
            <div
              key={index}
              className={cn(
                "p-3 rounded-lg cursor-pointer transition-colors",
                isActive
                  ? "bg-accent border-l-4 border-primary"
                  : "bg-muted hover:bg-accent/50"
              )}
              onClick={() => handleClickUtterance(utterance.start)}
            >
              <Badge
                variant="outline"
                className="mb-2"
                style={{ backgroundColor: speakerColor, color: '#fff', borderColor: speakerColor }}
              >
                {displayName(utterance.speaker)}
              </Badge>
              <p className="text-sm whitespace-pre-wrap">
                {utterance.text}
              </p>
              <p className="text-xs text-muted-foreground mt-2">
                {formatTime(utterance.start)} - {formatTime(utterance.end)}
              </p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
