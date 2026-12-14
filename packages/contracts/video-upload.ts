// Leave time between each watchdog for error reporting and receipt recovery.
export const VIDEO_CONVERT_MS=75_000;
export const VIDEO_PART_MS=25_000;
export const VIDEO_CHUNK_BYTES = 1024 * 1024;
export const VIDEO_INPUT_BYTES = 24 * VIDEO_CHUNK_BYTES;

export type VideoUploadStart = Readonly<{ requestId: string; bytes: number; sha256: string }>;
export type VideoUploadProgress = Readonly<{
  id: string; offset: number; bytes: number; expiresAt: number; ready: boolean;
}>;
export type ReadyVideoUpload = VideoUploadProgress & { readonly ready: true };

export const videoUploadFaults = ['invalid', 'unauthorized', 'not_found', 'gone', 'conflict', 'checksum', 'capacity', 'busy', 'storage'] as const;
export type VideoUploadFault = typeof videoUploadFaults[number];

export function parseVideoUploadProgress(value: unknown, bytes: number): VideoUploadProgress | undefined {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > VIDEO_INPUT_BYTES ||
      !value || typeof value !== 'object' || Array.isArray(value)) return;
  const result = value as Record<string, unknown>;
  const { id, offset, expiresAt, ready } = result;
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) ||
      result.bytes !== bytes || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > bytes ||
      (offset !== bytes && offset % VIDEO_CHUNK_BYTES !== 0) || typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || ready !== (offset === bytes)) return;
  return Object.freeze({ id, offset, bytes, expiresAt, ready });
}
