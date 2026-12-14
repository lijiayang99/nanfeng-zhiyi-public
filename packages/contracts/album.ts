export type AlbumPhoto = {
  id: string;
  uploaderId: 'a' | 'b';
  createdAt: string;
  width: number;
  height: number;
};

export type AlbumCursor = Pick<AlbumPhoto, 'createdAt' | 'id'>;
export type AlbumOrder = { orderVersion: string; customOrder: boolean };
export type AlbumOrderChange = { orderVersion: string } & ({ id: string; targetId: string } | { reset: true });
export type AlbumPage = { photos: AlbumPhoto[]; more: boolean } & Partial<AlbumOrder>;
export const MAX_MOMENT_SOURCES = 9;

export const ALBUM_NOTE_LIMIT = 300;
export type AlbumNote = { text: string; revision: number };
export type AlbumBack = {
  photo: AlbumPhoto;
  notes: Record<AlbumPhoto['uploaderId'], AlbumNote>;
  stories: { id: string; date: string; title: string; revision: number }[];
};

export function parseAlbumNote(value: unknown): AlbumNote | null {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return null;
  const {text, revision} = value as Partial<AlbumNote>;
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0') ||
      text.trim().length > ALBUM_NOTE_LIMIT || typeof revision !== 'number' ||
      !Number.isInteger(revision) || revision < 0 || revision > 2147483647) return null;
  return {text: text.trim(), revision};
}

export type AlbumRemovalConfirmation = { revisionA: number; revisionB: number; proof: string };
export function validAlbumRemoval(value: unknown): value is AlbumRemovalConfirmation {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return false;
  const {revisionA,revisionB,proof} = value as Partial<AlbumRemovalConfirmation>;
  const valid = (n:unknown) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 2147483647;
  return valid(revisionA) && valid(revisionB) && typeof proof === 'string' && /^[a-f0-9]{64}$/.test(proof);
}
