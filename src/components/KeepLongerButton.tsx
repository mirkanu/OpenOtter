"use client";

import { Pin } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

interface KeepLongerButtonProps {
  recordingId: string;
  pinnedUntil: string | null;
  // Audio file has been unlinked by /api/cron/cleanup (recordings.audio_expired=1).
  // Pinning does nothing useful without the audio, so the button is disabled
  // regardless of pin state when this is true.
  audioExpired?: boolean;
}

// SQLite's datetime('now') yields "YYYY-MM-DD HH:MM:SS" in UTC. `new Date()`
// parses that space-separated form as LOCAL time in V8, which would skew the
// comparison by the browser's UTC offset. Normalize to an explicit UTC ISO
// string so the expiry check is timezone-independent.
function isPinActive(pinnedUntil: string | null): boolean {
  if (!pinnedUntil) return false;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(pinnedUntil)
    ? pinnedUntil.replace(" ", "T") + "Z"
    : pinnedUntil;
  const timestamp = new Date(normalized).getTime();
  return Number.isFinite(timestamp) && timestamp > Date.now();
}

// Sits next to ExportButton on /recordings/[id]. POSTs to
// /api/recordings/[id]/pin, which sets pinned_until = now + 30 days and
// advances delete_after. The button reflects whether that window is still
// open, so once the pin lapses the recording becomes eligible for cleanup and
// the button returns to its "Keep longer" label and is clickable again.
// MUST call router.refresh() before the toast so the parent server component
// re-reads recording.pinned_until and re-renders the button.
export function KeepLongerButton({ recordingId, pinnedUntil, audioExpired = false }: KeepLongerButtonProps) {
  const router = useRouter();

  // Recomputed each render; the comparison is against now+30d so a re-render
  // microseconds later cannot flip the result and cause a hydration mismatch.
  const isActive = isPinActive(pinnedUntil);
  // audio-expired wins regardless of pin state. Pinning a row without audio
  // does nothing useful — the 30-day extension applies to a file we no longer
  // hold — so the button is permanently inert in this state.
  const isDisabled = isActive || audioExpired;

  async function handleClick() {
    // Defense in depth: a programmatic click could still hit a disabled
    // button, but the network call would be pointless. Skip it.
    if (audioExpired) return;
    try {
      const res = await fetch(`/api/recordings/${recordingId}/pin`, { method: "POST" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      // MANDATORY — refresh the server component so recording.pinned_until
      // is re-read and the button re-renders in its disabled "Pinned" state.
      await router.refresh();
      toast.success("Pinned for 30 more days");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to pin recording");
    }
  }

  // Label + tooltip split: aria-label is for screen readers, title= drives the
  // desktop hover tooltip (shadcn Button does not add a default title on a
  // disabled child). Both are needed because disabled buttons do not trigger
  // hover tooltips from aria-label alone.
  const label = audioExpired ? "Audio expired" : isActive ? "Pinned" : "Keep longer";
  const tooltipText = audioExpired
    ? "Audio already expired"
    : isActive
    ? "Pinned (kept for at least 30 more days)"
    : "Keep this recording for 30 more days";

  return (
    <Button
      onClick={handleClick}
      disabled={isDisabled}
      variant="outline"
      aria-disabled={isDisabled}
      aria-label={tooltipText}
      title={tooltipText}
    >
      <Pin className="h-4 w-4" />
      {label}
    </Button>
  );
}