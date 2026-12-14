import type { ArchiveEntry } from './archive.ts';
import type { Message } from './chat.ts';

export type ContextTarget = { kind: 'message'; seq: number } | { kind: 'archive'; id: string };
export type ContextDirection = 'around' | 'before' | 'after';
export type ContextRow = { kind: 'message'; message: Message } | { kind: 'archive'; entry: ArchiveEntry };
export type ContextPage = { rows: ContextRow[]; older: boolean; newer: boolean };

export function contextRowId(target: ContextTarget) {
  return target.kind === 'message' ? 'msg-' + target.seq : 'archive-' + target.id;
}
