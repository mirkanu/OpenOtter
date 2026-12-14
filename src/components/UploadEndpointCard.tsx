"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

interface UploadEndpointCardProps {
  /** The whole address, secret included, or null when it is not configured. */
  url: string | null;
}

/**
 * The address a recording can be pushed to.
 *
 * It is shown at the top of the settings screen because the owner has to
 * type it into their recorder, on their phone, by hand. There is no other
 * place they can get it from, so it is in full and there is a button that
 * copies it.
 */
export function UploadEndpointCard({ url }: UploadEndpointCardProps) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      toast.success("Upload address copied");
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The clipboard is not always available — a browser may refuse it
      // without a user gesture, or the page may not be served over TLS.
      // The address is on screen and selectable either way.
      toast.error("Could not copy — select the address and copy it by hand");
    }
  }

  return (
    <Card className="mb-6 border-primary/30">
      <CardHeader>
        <CardTitle className="text-xl">Push a recording from your phone</CardTitle>
        <CardDescription>
          {url ? (
            <>
              In Voice Recorder Pro, set the export address to this and share
              a recording. It appears here within seconds — no browser, no
              file picker.
            </>
          ) : (
            <>
              The upload endpoint is not configured on this server, so there
              is no address to push a recording to.
            </>
          )}
        </CardDescription>
      </CardHeader>
      {url ? (
        <CardContent>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            <code
              data-testid="upload-endpoint-url"
              className="flex-1 overflow-x-auto rounded-md border bg-muted px-3 py-2 font-mono text-sm break-all"
            >
              {url}
            </code>
            <Button type="button" variant="outline" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            This address carries a shared secret: anyone who has it can push
            a recording to this server. It is not stored in the database, and
            it appears nowhere else.
          </p>
        </CardContent>
      ) : null}
    </Card>
  );
}
