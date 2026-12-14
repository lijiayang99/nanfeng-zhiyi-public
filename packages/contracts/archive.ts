import type { HistoryFilter, HistorySearch } from './chat.ts';

export type ArchiveEntry = {
  id: string;
  speakerId: 'a' | 'b' | 'system';
  at: number;
  ordinal: number;
  text: string | null;
  image: string | null;
  showTime: boolean;
};

export type ArchiveCursor = Pick<ArchiveEntry, 'at' | 'ordinal' | 'id'>;
export type ArchivePage = { entries: ArchiveEntry[]; more: boolean };
export type ArchiveSearch = HistorySearch & { q?: string; filter?: HistoryFilter };
export type ArchiveDays = { days: { date: string; count: number }[] };

export const ARCHIVE_IMPORT_MAX_ENTRIES = 640;
export const ARCHIVE_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const ARCHIVE_IMAGE_MAX_BYTES = 512 * 1024;
export const ARCHIVE_TEXT_MAX_BYTES = 64 * 1024;
export const ARCHIVE_PAGE_MAX_ENTRIES = 50;
export const ARCHIVE_PAGE_MAX_IMAGE_BYTES = 1024 * 1024;
export const ARCHIVE_DAY_PAGE_LIMIT = 366;

export const ARCHIVE_DATE_LIMIT = 8_640_000_000_000_000;
export const ARCHIVE_MINUTE_MS = 60_000;

export function validArchiveId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);
}

export function validArchiveCursor(cursor: ArchiveCursor): boolean {
  return Boolean(cursor) && validArchiveId(cursor.id) &&
    Number.isSafeInteger(cursor.at) && Math.abs(cursor.at) <= ARCHIVE_DATE_LIMIT && cursor.at % ARCHIVE_MINUTE_MS === 0 &&
    Number.isSafeInteger(cursor.ordinal) && cursor.ordinal > 0;
}
