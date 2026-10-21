"use client";

import { Pin } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

interface KeepLongerButtonProps {
  recordingId: string;
  pinned: boolean;
}

// Sits next to ExportButton on /recordings/[id]. POSTs to
// /api/recordings/[id]/pin (sets pinned=1 and pushes delete_after out
// ≥30 days). MUST call router.refresh() before the toast so the parent
// server component re-reads recording.pinned and re-renders the button
// in its disabled "Pinned" state.
export function KeepLongerButton({ recordingId, pinned }: KeepLongerButtonProps) {
  const router = useRouter();

  async function handleClick() {
    try {
      const res = await fetch(`/api/recordings/${recordingId}/pin`, { method: "POST" });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      // MANDATORY — refresh server component so recording.pinned becomes 1
      // and the button below re-renders as "Pinned" disabled.
      await router.refresh();
      toast.success("Pinned for 30 more days");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to pin recording");
    }
  }

  return (
    <Button
      onClick={handleClick}
      disabled={pinned}
      variant="outline"
      aria-disabled={pinned}
      aria-label={
        pinned
          ? "Pinned (kept for at least 30 more days)"
          : "Keep this recording for 30 more days"
      }
    >
      <Pin className="h-4 w-4" />
      {pinned ? "Pinned" : "Keep longer"}
    </Button>
  );
}
