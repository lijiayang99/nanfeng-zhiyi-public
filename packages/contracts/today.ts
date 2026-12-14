import { validDate } from './anniversary.ts';

export const todayStatuses = ['talk', 'hug', 'quiet', 'well'] as const;
export type TodayStatus = typeof todayStatuses[number];
export type TodayMember = 'a' | 'b';
export type TodaySide = {
  status: TodayStatus | null;
  statusRevision: number;
  responded: boolean;
  responseRevision: number;
};
export type TodayRecord = { day: string; a: TodaySide; b: TodaySide };
export type TodayView = {
  day: string; serverNow: number; expiresAt: number;
  mine: TodaySide; theirs: TodaySide;
};
export type TodayChange = { day: string; statusRevision: number } & (
  { action: 'status'; status: TodayStatus | null } |
  { action: 'response'; responded: boolean; responseRevision: number }
);

export const TODAY_MAX_REVISION = 2147483647;
const dayMs = 86_400_000, beijingOffset = 8 * 3_600_000;
export function todayWindow(now: number) {
  const local = now + beijingOffset;
  return { day: new Date(local).toISOString().slice(0,10), expiresAt: (Math.floor(local / dayMs) + 1) * dayMs - beijingOffset };
}

export function emptyTodaySide(): TodaySide {
  return { status: null, statusRevision: 0, responded: false, responseRevision: 0 };
}

function isStatus(status: unknown): status is TodayStatus | null {
  return status === null || todayStatuses.some(value => status === value);
}

function isRevision(revision: unknown): revision is number {
  return typeof revision === 'number' && Number.isInteger(revision) && revision >= 0 && revision <= TODAY_MAX_REVISION;
}

export function parseTodayChange(value: Record<string, unknown>): TodayChange | null {
  const { action, day, statusRevision, status, responded, responseRevision } = value;
  if (!validDate(day) || !isRevision(statusRevision)) return null;
  const allowed = (keys: string[]) => Object.keys(value).every(key => ['action','day','statusRevision',...keys].includes(key));
  if (action === 'status' && allowed(['status']) && isStatus(status)) return { action, day, statusRevision, status };
  if (action === 'response' && allowed(['responded','responseRevision']) && statusRevision > 0 &&
      isRevision(responseRevision) && typeof responded === 'boolean') return { action, day, statusRevision, responded, responseRevision };
  return null;
}

function validSide(value: unknown): value is TodaySide {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4) return false;
  const { status, statusRevision, responded, responseRevision } = value as Record<string, unknown>;
  return isStatus(status) && isRevision(statusRevision) && isRevision(responseRevision) &&
    responded === (responseRevision % 2 === 1) && (status === null ? responseRevision === 0 : statusRevision > 0);
}

export function validTodayRecord(value: unknown): value is TodayRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { day, a, b } = value as Record<string, unknown>;
  return validDate(day) && validSide(a) && validSide(b) && (a.statusRevision > 0 || b.statusRevision > 0);
}

export function validTodayView(value: unknown): value is TodayView {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 5) return false;
  const { day, serverNow, expiresAt, mine, theirs } = value as TodayView;
  if (!validDate(day) || !Number.isSafeInteger(serverNow) || Math.abs(serverNow) > 8.64e15 - dayMs) return false;
  const current = todayWindow(serverNow);
  return day === current.day && expiresAt === current.expiresAt && validSide(mine) && validSide(theirs);
}
