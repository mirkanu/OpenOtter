"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

/**
 * The button that names a recording's speakers.
 *
 * A recording that was transcribed before the app stored its AssemblyAI
 * transcript id can still be named: the endpoint finds the transcript and
 * names it in place, without the audio being transcribed again and without
 * the transcript's text changing.
 *
 * The button reports what happened, because the three outcomes are genuinely
 * different: the speakers were named, the feature is switched off, or this
 * recording has only one voice (so there was nothing to name).
 */
export function IdentifySpeakersButton({
  recordingId,
  disabled,
}: {
  recordingId: string;
  /** The recording has no transcript to name. */
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);

  const handleClick = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/recordings/${recordingId}/identify-speakers`, {
        method: "POST",
      });
      const body = (await res.json().catch(() => ({}))) as {
        status?: string;
        reason?: string;
        error?: string;
        names?: Record<string, string>;
      };

      if (!res.ok) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }

      const named = Object.keys(body.names ?? {}).length;

      if (body.status === "named") {
        if (named === 0) {
          // Nothing was named: the service could not tell any of the
          // speakers apart from the list. The recording is unchanged.
          toast.info("No speaker could be identified from your list");
          return;
        }
        // The names live on the server, so the page is reloaded to show them.
        window.location.reload();
        return;
      }

      if (body.status === "single-speaker") {
        toast.info("This recording has one speaker, so there was nothing to name");
        return;
      }

      if (body.status === "disabled") {
        toast.info("Speaker names are switched off — set a list in Settings");
        return;
      }

      toast.error(body.reason ?? "The speakers could not be named");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Naming the speakers failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button variant="outline" size="sm" onClick={handleClick} disabled={busy || disabled}>
      {busy ? "Naming…" : "Name speakers"}
    </Button>
  );
}
