import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  emptyTodaySide, todayWindow, TODAY_MAX_REVISION, validTodayRecord,
  type TodayChange, type TodayMember, type TodayRecord, type TodayView,
} from '../../../packages/contracts/today.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

export const todaySchema = `
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS today_card jsonb;
`;

async function readToday(tx: Transaction, day: string) {
  const { rows:[{ saved }] } = await tx.query<{ saved: unknown }>('SELECT today_card AS saved FROM room_sequence WHERE room=1');
  if (saved !== null && !validTodayRecord(saved)) throw new Error('Invalid shared today card');
  if (saved?.day === day) return saved;
  if (saved) await tx.query('UPDATE room_sequence SET today_card=NULL WHERE room=1');
  return { day, a: emptyTodaySide(), b: emptyTodaySide() } satisfies TodayRecord;
}

function peer(member: TodayMember): TodayMember { return member === 'a' ? 'b' : 'a'; }

async function applyChange(tx: Transaction, record: TodayRecord, member: TodayMember, change: TodayChange) {
  if (record.day !== change.day) return 'conflict' as const;
  // Each response belongs to one exact version of the other person's status.
  const side = record[change.action === 'status' ? member : peer(member)];
  if (change.action === 'status') {
    const same = side.status === change.status;
    if (same && (side.statusRevision === change.statusRevision || side.statusRevision === change.statusRevision + 1)) return false;
    if (side.statusRevision !== change.statusRevision || side.statusRevision === TODAY_MAX_REVISION) return 'conflict' as const;
    Object.assign(side, emptyTodaySide(), { status: change.status, statusRevision: change.statusRevision + 1 });
  } else {
    if (!side.status || side.statusRevision !== change.statusRevision) return 'conflict' as const;
    const same = side.responded === change.responded;
    if (same && (side.responseRevision === change.responseRevision || side.responseRevision === change.responseRevision + 1)) return false;
    if (side.responseRevision !== change.responseRevision || side.responseRevision === TODAY_MAX_REVISION) return 'conflict' as const;
    side.responded = change.responded;
    side.responseRevision++;
  }
  await tx.query('UPDATE room_sequence SET today_card=$1::jsonb WHERE room=1',[JSON.stringify(record)]);
  return true;
}

export function createToday(db: PGlite, now: () => number) {
  return {
    async today(digest: string, change?: TodayChange): Promise<{ view: TodayView; changed: boolean } | 'unauthorized' | 'conflict'> {
      return db.transaction(async tx => {
        const member = await lockSession(tx,digest);
        if (member !== 'a' && member !== 'b') return 'unauthorized';
        await lockRoom(tx);
        const serverNow = now();
        const window = todayWindow(serverNow);
        const record = await readToday(tx, window.day);
        const changed = change ? await applyChange(tx, record, member, change) : false;
        if (changed === 'conflict') return changed;
        return { changed, view: { ...window, serverNow, mine: record[member], theirs: record[peer(member)] } };
      });
    },
  };
}
