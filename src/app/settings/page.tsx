import { getStorageStats } from "@/lib/vercel-blob";
import { getDatabase } from "@/lib/database";
import { isSecretStorageReady, listSecretState } from "@/lib/secrets";
import { getNotificationEmail, getSpeakerIdentificationState } from "@/lib/settings";
import { resolveNotificationEmail } from "@/lib/email";
import { uploadEndpointUrl } from "@/lib/upload-endpoint";
import { SettingsForm } from "@/components/SettingsForm";
import { UploadEndpointCard } from "@/components/UploadEndpointCard";

export const dynamic = "force-dynamic";

// CRITICAL: this file is a SERVER component (no 'use client').
// getStorageStats() uses fs/promises and cannot be imported into a client
// component. The server shell fetches the data and passes it as props to
// the client form below.
export default async function SettingsPage() {
  const db = getDatabase();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = 'default_retention_days'")
    .get() as { value: string } | undefined;
  const initialRetentionDays = parseInt(row?.value ?? "7", 10);
  const initialStats = await getStorageStats();
  const speakers = getSpeakerIdentificationState();

  // The address a recording can be pushed to. It is read from the
  // environment here, on the server, because the screen is rendered per
  // request — so the secret reaches no other response.
  const uploadEndpoint = uploadEndpointUrl();

  return (
    <main className="container mx-auto p-6">
      <h1 className="text-2xl font-semibold mb-6">Settings</h1>
      <UploadEndpointCard url={uploadEndpoint} />
      <SettingsForm
        initialRetentionDays={initialRetentionDays}
        initialStats={initialStats}
        initialSecrets={listSecretState()}
        secretStorageReady={isSecretStorageReady()}
        initialNotificationEmail={getNotificationEmail()}
        effectiveNotificationEmail={resolveNotificationEmail()}
        initialKnownSpeakers={speakers.knownSpeakers}
        initialSpeakerIdentificationMode={speakers.mode}
        initialSpeakerIdentificationEnabled={speakers.enabled}
      />
    </main>
  );
}
