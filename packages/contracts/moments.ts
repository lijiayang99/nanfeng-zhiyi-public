import { validDate } from './anniversary.ts';
import { MAX_MOMENT_SOURCES } from './album.ts';

export type Moment = {
  id: string;
  date: string;
  title: string;
  body: string;
  kind: 'day' | 'memory';
  shareAI: boolean;
  revision: number;
  sourceSeqs?: number[];
  sources?: {seq:number; photo:string|null}[];
  albumPhotoIds?: string[];
};

export type MomentInput = Omit<Moment, 'id' | 'revision' | 'sources'> & Partial<Pick<Moment, 'id' | 'revision'>>;

export const MOMENT_LIMIT = 100;
export const MOMENT_TITLE_LIMIT = 60;
export const MOMENT_BODY_LIMIT = 1000;
const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function validMomentVersion(id: unknown, revision: unknown): boolean {
  return typeof id === 'string' && UUID.test(id) && typeof revision === 'number' &&
    Number.isInteger(revision) && revision >= 1 && revision <= 2147483647;
}

export function parseMoment(value: unknown): MomentInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { id, revision, date, title, body, kind, shareAI = false } = value as Record<string, unknown>;
  if (!validDate(date) || (kind !== 'day' && kind !== 'memory') ||
      typeof title !== 'string' || typeof body !== 'string' ||
      typeof shareAI !== 'boolean' || (shareAI && kind !== 'memory')) return null;
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  if (!cleanTitle || cleanTitle.length > MOMENT_TITLE_LIMIT || cleanBody.length > MOMENT_BODY_LIMIT ||
      cleanTitle.includes('\0') || cleanBody.includes('\0')) return null;
  const input: MomentInput = { date, title: cleanTitle, body: cleanBody, kind, shareAI };
  const links = (value as Record<string, unknown>).sourceSeqs;
  if (links !== undefined) {
    if (kind !== 'memory' || !Array.isArray(links) || links.length > MAX_MOMENT_SOURCES ||
        links.some(n=>!Number.isSafeInteger(n) || n<1 || n>2147483647) || new Set(links).size!==links.length) return null;
    input.sourceSeqs = [...links];
  }
  const photos = (value as Record<string, unknown>).albumPhotoIds;
  if (photos !== undefined) {
    if (kind !== 'memory' || !Array.isArray(photos) || photos.length > MAX_MOMENT_SOURCES ||
        photos.some(id => typeof id !== 'string' || !UUID.test(id))) return null;
    const ids = photos.map(id => id.toLowerCase());
    if (new Set(ids).size !== ids.length ||
        (id === undefined && (input.sourceSeqs?.length ?? 0) + ids.length > MAX_MOMENT_SOURCES)) return null;
    input.albumPhotoIds = ids;
  }
  if (id === undefined && revision === undefined) return input;
  if (!validMomentVersion(id, revision)) return null;
  return { ...input, id: id as string, revision: revision as number };
}

export function localCalendarDate(now = new Date()): string {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())).toISOString().slice(0, 10);
}

// Dates are calendar days. A Feb. 29 anniversary falls on Feb. 28 in non-leap years.
export function momentCountdown(date: string, now = new Date()): { days: number; nextDate: string } {
  const today = Date.parse(localCalendarDate(now));
  const original = Date.parse(date);
  const [, month, day] = date.split('-').map(Number);
  function inYear(year: number) {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return Date.UTC(year, month - 1, Math.min(day, lastDay));
  }
  let next = original;
  if (original < today) {
    const year = now.getFullYear();
    next = inYear(year);
    if (next < today) next = inYear(year + 1);
  }
  return { days: (next - today) / DAY_MS, nextDate: new Date(next).toISOString().slice(0, 10) };
}

// One read-only view of the room. Only sequence numbers cross this boundary.
export type MemoryDay = { firstMessage: number | null; firstPhoto: number | null };
