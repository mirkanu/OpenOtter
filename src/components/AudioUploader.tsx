"use client";

import { useState, useCallback } from "react";
import { isValidAudioFile } from "@/lib/validation";
import type { UploadResponse } from "@/lib/types";

interface AudioUploaderProps {
  onUploadComplete: (
    filepath: string,
    jobId: string,
    filename: string,
    fileCreatedAt?: string,
    recordedAt?: string | null
  ) => void;
}

export default function AudioUploader({ onUploadComplete }: AudioUploaderProps) {
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleFileSelect = useCallback(async (file: File) => {
    if (!isValidAudioFile(file)) {
      setError("Please select an MP3, WAV, M4A, or AAC audio file");
      return;
    }

    const MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024;
    if (file.size > MAX_FILE_SIZE) {
      setError("File size exceeds 5GB limit. Please use a smaller file.");
      return;
    }

    if (file.size === 0) {
      setError("File is empty. Please select a valid audio file.");
      return;
    }

    setUploading(true);
    setProcessing(false);
    setProgress(0);
    setError(null);

    try {
      const CHUNK_SIZE = 10 * 1024 * 1024; // 10MB per chunk
      const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
      const sessionUploadId = crypto.randomUUID();
      let bytesSent = 0;

      const uploadChunk = (chunkIndex: number): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const start = chunkIndex * CHUNK_SIZE;
          const end = Math.min(start + CHUNK_SIZE, file.size);
          const chunk = file.slice(start, end);

          const formData = new FormData();
          formData.append("uploadId", sessionUploadId);
          formData.append("chunkIndex", chunkIndex.toString());
          formData.append("totalChunks", totalChunks.toString());
          formData.append("chunk", chunk);
          formData.append("filename", file.name);

          if (chunkIndex === totalChunks - 1) {
            formData.append("fileLastModified", file.lastModified.toString());
          }

          const xhr = new XMLHttpRequest();
          const chunkStart = bytesSent;

          xhr.upload.addEventListener("progress", (e) => {
            if (e.lengthComputable) {
              const totalSent = chunkStart + e.loaded;
              setProgress(Math.round((totalSent / file.size) * 100));
            }
          });

          xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              try {
                bytesSent = end;
                resolve(JSON.parse(xhr.responseText) as Record<string, unknown>);
              } catch {
                reject(new Error(`Chunk ${chunkIndex}: invalid server response`));
              }
            } else {
              try {
                const err = JSON.parse(xhr.responseText);
                reject(new Error(`Chunk ${chunkIndex} failed (HTTP ${xhr.status}): ${err.error || "unknown"}`));
              } catch {
                reject(new Error(`Chunk ${chunkIndex} failed (HTTP ${xhr.status})`));
              }
            }
          });

          xhr.addEventListener("error", () => reject(new Error(`Chunk ${chunkIndex}: network error`)));
          xhr.addEventListener("abort", () => reject(new Error(`Chunk ${chunkIndex}: cancelled`)));

          xhr.open("POST", "/api/upload/chunk");
          xhr.send(formData);
        });

      // Upload all chunks sequentially
      let assemblyUploadId: string | null = null;
      for (let i = 0; i < totalChunks; i++) {
        const result = await uploadChunk(i);
        if (result.assembling && result.uploadId) {
          assemblyUploadId = result.uploadId as string;
        }
      }

      if (!assemblyUploadId) {
        throw new Error("Upload completed but no assembly ID returned");
      }

      // Switch to processing state while server assembles chunks in background
      setProgress(100);
      setProcessing(true);

      const uploadData = await new Promise<UploadResponse>((resolve, reject) => {
        let networkErrors = 0;
        let shouldStop = false;
        const MAX_NETWORK_ERRORS = 60;

        const poll = async () => {
          if (shouldStop) return;

          try {
            const res = await fetch(`/api/upload/status/${assemblyUploadId}`);
            const data = await res.json();
            networkErrors = 0; // reset on success
            if (data.status === "complete") {
              shouldStop = true;
              return resolve(data.result as UploadResponse);
            }
            if (data.status === "error") {
              shouldStop = true;
              return reject(new Error(`Assembly failed: ${data.error}`));
            }
            setTimeout(poll, 2000);
          } catch {
            // iOS Safari often throws "Load failed" immediately after a large XHR upload —
            // retry silently rather than giving up with exponential backoff
            networkErrors++;
            if (networkErrors >= MAX_NETWORK_ERRORS) {
              shouldStop = true;
              reject(new Error("Upload complete but Safari couldn't confirm. The file uploaded successfully — check your Recordings page."));
              return;
            }
            const backoffDelay = Math.min(5000 * Math.pow(1.5, networkErrors - 1), 30000);
            setTimeout(poll, backoffDelay);
          }
        };

        // Add a small grace delay so Safari's network stack settles after the XHR
        // without making the user stare at a frozen page for 10s on iOS.
        setTimeout(poll, 500);
      });

      setProcessing(false);

      // Submit transcription job
      const transcribeResponse = await fetch("/api/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filepath: uploadData.filepath,
          filename: uploadData.filename,
          fileCreatedAt: uploadData.fileCreatedAt,
          recordedAt: uploadData.recordedAt,
        }),
      });

      if (!transcribeResponse.ok) {
        throw new Error("Failed to submit transcription job");
      }

      const transcribeData = await transcribeResponse.json();
      onUploadComplete(
        uploadData.filepath,
        transcribeData.jobId,
        uploadData.filename,
        uploadData.fileCreatedAt,
        uploadData.recordedAt
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setError(message);
    } finally {
      setUploading(false);
      setProcessing(false);
    }
  }, [onUploadComplete]);

  return (
    <div className="w-full">
      <div className="flex items-center justify-center w-full">
        <label className="flex flex-col items-center justify-center w-full h-64 border-2 border-gray-300 border-dashed rounded-lg cursor-pointer bg-gray-50 hover:bg-gray-100">
          <div className="flex flex-col items-center justify-center pt-5 pb-6">
            {uploading ? (
              <div className="text-center">
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-600 mx-auto mb-4"></div>
                <p className="text-sm text-gray-600">
                  {processing ? "Processing…" : `Uploading… ${progress}%`}
                </p>
              </div>
            ) : (
              <>
                <svg className="w-8 h-8 mb-4 text-gray-500" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 20 16">
                  <path stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 13h3a3 3 0 0 0 0-6h-.025A5.56 5.56 0 0 0 16 6.5 5.5 5.5 0 0 0 5.207 5.021C5.137 5.017 5.071 5 5 5a4 4 0 0 0 0 8h2.167M10 15V6m0 0L8 8m2-2 2 2"/>
                </svg>
                <p className="mb-2 text-sm text-gray-500"><span className="font-semibold">Click to upload</span> or drag and drop</p>
                <p className="text-xs text-gray-500">MP3, WAV, M4A, or AAC (MAX. 5GB)</p>
              </>
            )}
          </div>
          <input
            type="file"
            className="hidden"
            accept="audio/*,.mp3,.wav,.m4a,.aac"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleFileSelect(file);
            }}
            disabled={uploading}
          />
        </label>
      </div>
      {error && (
        <div className="mt-4 p-4 bg-red-50 border border-red-200 rounded-lg">
          <p className="text-sm text-red-800">{error}</p>
        </div>
      )}
    </div>
  );
}
