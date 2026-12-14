export type MediaDraft = {
  kind: 'image' | 'audio';
  blob: Blob;
  url: string;
  mime: string;
  durationMs: number | null;
};

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
export const PHOTO_LIMIT = 9;
