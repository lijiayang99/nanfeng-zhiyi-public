import { MAX_MOMENT_SOURCES } from './album.ts';
import { validDate } from './anniversary.ts';
import { MOMENT_TITLE_LIMIT, parseMoment, validMomentVersion, type MomentInput } from './moments.ts';

export const WISH_LIMIT = 100;
export const WISH_NOTE_LIMIT = 300;
export type WishKind = 'go' | 'do';
export type Wish = {
  id: string;
  revision: number;
  kind: WishKind;
  title: string;
  note: string;
  completedOn: string | null;
  memoryId: string | null;
};

type Version = Pick<Wish, 'id' | 'revision'>;
export type WishChange = Version & (
  | { action: 'save'; kind: WishKind; title: string; note: string }
  | { action: 'complete'; date: string }
  | { action: 'reopen' | 'remove' }
  | { action: 'record'; recordingId: string; date: string; title: string; body: string; albumPhotoIds?: string[] }
);
export type WishReceipt = { wish: Wish | null };
export type WishRecording = Extract<WishChange, { action: 'record' }>;

export function validWishText(text: string) {
  return !/[\u0000\ud800-\udfff]/u.test(text);
}

export function wishDraft(kind: unknown, title: unknown, note: unknown) {
  if ((kind !== 'go' && kind !== 'do') || typeof title !== 'string' || typeof note !== 'string') return null;
  const cleanTitle = title.trim(), cleanNote = note.trim();
  if (!cleanTitle || cleanTitle.length > MOMENT_TITLE_LIMIT || cleanNote.length > WISH_NOTE_LIMIT ||
      !validWishText(cleanTitle) || !validWishText(cleanNote)) return null;
  return { kind, title: cleanTitle, note: cleanNote } satisfies Pick<Wish, 'kind' | 'title' | 'note'>;
}

export function wishMemory(change: WishRecording): MomentInput {
  return { kind: 'memory', date: change.date, title: change.title, body: change.body, shareAI: false, albumPhotoIds: change.albumPhotoIds };
}

export function parseWishChange(input: Record<string, unknown>): WishChange | null {
  const { action, id, revision } = input;
  if (typeof id !== 'string' || typeof revision !== 'number' ||
      !validMomentVersion(id, action === 'save' && revision === 0 ? 1 : revision)) return null;
  const version = { id: id.toLowerCase(), revision };
  const keys = (...allowed: string[]) => Object.keys(input).every(key => ['action', 'id', 'revision', ...allowed].includes(key));
  if (action === 'save' && keys('kind', 'title', 'note')) {
    const draft = wishDraft(input.kind, input.title, input.note);
    return draft && { ...version, action, ...draft };
  }
  if (action === 'complete' && keys('date') && validDate(input.date)) return { ...version, action, date: input.date };
  if ((action === 'reopen' || action === 'remove') && keys()) return { ...version, action };
  if (action !== 'record' || !keys('recordingId', 'date', 'title', 'body', 'albumPhotoIds') ||
      typeof input.recordingId !== 'string' || !validMomentVersion(input.recordingId, 1)) return null;
  const memory = parseMoment({ kind: 'memory', date: input.date, title: input.title, body: input.body, albumPhotoIds: input.albumPhotoIds });
  if (!memory || !validWishText(memory.body) || !validWishText(memory.title) ||
      (memory.albumPhotoIds?.length ?? 0) > MAX_MOMENT_SOURCES) return null;
  return { ...version, action, recordingId: input.recordingId.toLowerCase(), date: memory.date,
    title: memory.title, body: memory.body, albumPhotoIds: memory.albumPhotoIds };
}

// A transport-level success alone must never dismiss a pending edit.
export function matchesWishReceipt(change: WishChange, result: unknown): result is WishReceipt {
  if (!result || typeof result !== 'object' || !('wish' in result)) return false;
  if (change.action === 'remove') return result.wish === null;
  if (!result.wish || typeof result.wish !== 'object') return false;
  const wish = result.wish as Partial<Wish>;
  if (wish.id !== change.id || wish.revision !== change.revision + 1 ||
      !wishDraft(wish.kind, wish.title, wish.note) ||
      (wish.completedOn !== null && !validDate(wish.completedOn)) ||
      (wish.memoryId !== null && (!wish.completedOn || !validMomentVersion(wish.memoryId, 1)))) return false;
  switch (change.action) {
    case 'save': return wish.title === change.title && wish.note === change.note && wish.kind === change.kind &&
      (change.revision !== 0 || wish.completedOn === null);
    case 'complete': return wish.completedOn === change.date && wish.memoryId === null;
    case 'reopen': return wish.completedOn === null;
    case 'record': return !!wish.memoryId;
  }
}
