"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

interface SettingsFormProps {
  initialRetentionDays: number;
  initialStats: { totalFiles: number; totalSize: number; uploadDir: string };
}

// Receives the snapshot taken by the server-component shell and PUTs
// /api/settings on Save. NEVER calls getStorageStats() — it lives behind
// a server component because it uses fs/promises.
export function SettingsForm({ initialRetentionDays, initialStats }: SettingsFormProps) {
  const [retentionDays, setRetentionDays] = useState<number>(initialRetentionDays);
  const [saving, setSaving] = useState(false);

  async function handleSave() {
    if (retentionDays < 1 || retentionDays > 365) {
      toast.error("Retention must be between 1 and 365 days");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ default_retention_days: retentionDays }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(err.error ?? `HTTP ${res.status}`);
      }
      toast.success("Settings saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-md">
      <div>
        <label className="text-sm font-medium block mb-2">
          Default audio retention (days)
        </label>
        <Input
          type="number"
          min={1}
          max={365}
          value={retentionDays}
          onChange={(e) => setRetentionDays(parseInt(e.target.value, 10) || 0)}
        />
        <p className="text-xs text-muted-foreground mt-1">
          Recordings older than this are purged by the daily cleanup job (1–365).
        </p>
      </div>
      <Button onClick={handleSave} disabled={saving}>
        {saving ? "Saving…" : "Save"}
      </Button>

      <div className="border-t pt-4">
        <h2 className="text-sm font-medium mb-2">Current storage</h2>
        <p className="text-sm text-muted-foreground">
          {initialStats.totalFiles} file{initialStats.totalFiles === 1 ? "" : "s"},{" "}
          {(initialStats.totalSize / (1024 * 1024 * 1024)).toFixed(2)} GB
        </p>
      </div>
    </div>
  );
}
