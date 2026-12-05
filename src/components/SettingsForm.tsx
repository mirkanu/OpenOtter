"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SecretState } from "@/lib/secrets";

interface SettingsFormProps {
  initialRetentionDays: number;
  initialStats: { totalFiles: number; totalSize: number; uploadDir: string };
  initialSecrets: SecretState[];
  secretStorageReady: boolean;
}

// Receives the snapshot taken by the server-component shell and PUTs
// /api/settings on Save. NEVER calls getStorageStats() — it lives behind
// a server component because it uses fs/promises.
//
// Secret VALUES are never held in props and never rendered: the server sends
// only the masked state (set / not set plus a fingerprint).
export function SettingsForm({
  initialRetentionDays,
  initialStats,
  initialSecrets,
  secretStorageReady,
}: SettingsFormProps) {
  const [retentionDays, setRetentionDays] = useState<number>(initialRetentionDays);
  const [saving, setSaving] = useState(false);
  const [secrets, setSecrets] = useState<SecretState[]>(initialSecrets);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [busySecret, setBusySecret] = useState<string | null>(null);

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

  async function handleSaveSecret(name: string) {
    const value = (secretValues[name] ?? "").trim();
    if (!value) {
      toast.error("A credential value is required");
      return;
    }
    setBusySecret(name);
    try {
      const res = await fetch("/api/settings/secret", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, value }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        secret?: SecretState;
      };
      if (!res.ok) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      if (body.secret) {
        setSecrets((current) =>
          current.map((s) => (s.name === name ? body.secret as SecretState : s))
        );
      }
      // Drop the value from component state so it is never rendered again.
      setSecretValues((current) => ({ ...current, [name]: "" }));
      toast.success("Credential saved");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save credential");
    } finally {
      setBusySecret(null);
    }
  }

  async function handleClearSecret(name: string, label: string) {
    if (!window.confirm(`Clear the ${label}?`)) return;
    setBusySecret(name);
    try {
      const res = await fetch(`/api/settings/secret?name=${encodeURIComponent(name)}`, {
        method: "DELETE",
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: string;
        secret?: SecretState;
      };
      if (!res.ok) {
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      if (body.secret) {
        setSecrets((current) =>
          current.map((s) => (s.name === name ? body.secret as SecretState : s))
        );
      }
      setSecretValues((current) => ({ ...current, [name]: "" }));
      toast.success("Credential cleared");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear credential");
    } finally {
      setBusySecret(null);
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

      <div className="border-t pt-4 space-y-4">
        <h2 className="text-sm font-medium">API keys</h2>
        <p className="text-xs text-muted-foreground">
          Keys are stored encrypted in the database. Only the fingerprint is shown
          back — the value is never sent to this page.
        </p>

        {!secretStorageReady && (
          <p className="text-xs text-destructive border border-destructive/50 rounded p-2">
            Secret storage is not initialised. Set OPENOTTER_SETTINGS_KEY in the
            server environment before storing a key here.
          </p>
        )}

        {secrets.map((secret) => (
          <div key={secret.name} className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label className="text-sm font-medium">{secret.label}</label>
              <span className="text-xs text-muted-foreground">
                {secret.isSet ? `set · ${secret.fingerprint}` : "not set"}
              </span>
            </div>
            <p className="text-xs text-muted-foreground">{secret.description}</p>
            <div className="flex gap-2">
              <Input
                type="password"
                autoComplete="off"
                placeholder={secret.isSet ? "Enter a new value to replace it" : "Paste the API key"}
                value={secretValues[secret.name] ?? ""}
                disabled={!secretStorageReady || busySecret === secret.name}
                onChange={(e) =>
                  setSecretValues((current) => ({
                    ...current,
                    [secret.name]: e.target.value,
                  }))
                }
              />
              <Button
                onClick={() => handleSaveSecret(secret.name)}
                disabled={!secretStorageReady || busySecret === secret.name}
              >
                {busySecret === secret.name ? "…" : "Save"}
              </Button>
              {secret.isSet && (
                <Button
                  variant="outline"
                  onClick={() => handleClearSecret(secret.name, secret.label)}
                  disabled={busySecret === secret.name}
                >
                  Clear
                </Button>
              )}
            </div>
          </div>
        ))}
      </div>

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
