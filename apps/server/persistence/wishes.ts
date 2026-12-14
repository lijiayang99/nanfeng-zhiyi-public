import type { PGlite, Transaction } from '@electric-sql/pglite';
import { listMoments, saveMomentWithId } from '../moments.ts';
import { MOMENT_TITLE_LIMIT } from '../../../packages/contracts/moments.ts';
import { WISH_LIMIT, WISH_NOTE_LIMIT, wishMemory, type Wish, type WishChange } from '../../../packages/contracts/wishes.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

export const wishesSchema = `
  CREATE TABLE IF NOT EXISTS shared_wishes (
    id uuid PRIMARY KEY,
    kind text CHECK (kind IN ('go','do')),
    title text NOT NULL CHECK (length(title)<=${MOMENT_TITLE_LIMIT}),
    note text NOT NULL CHECK (length(note)<=${WISH_NOTE_LIMIT}),
    completed_on date CHECK (completed_on BETWEEN DATE '1900-01-01' AND DATE '2199-12-31'),
    memory_id uuid UNIQUE,
    recording_id uuid,
    revision integer NOT NULL CHECK (revision>=1),
    removed boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((memory_id IS NULL) = (recording_id IS NULL)),
    CHECK (memory_id IS NULL OR completed_on IS NOT NULL),
    CHECK ((NOT removed AND kind IS NOT NULL AND length(btrim(title))>0) OR
      (removed AND kind IS NULL AND title='' AND note='' AND completed_on IS NULL AND memory_id IS NULL))
  );
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS shared_wish_count integer NOT NULL DEFAULT 0 CHECK (shared_wish_count>=0);
  CREATE OR REPLACE FUNCTION tally_shared_wishes() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE room_sequence SET shared_wish_count=shared_wish_count+CASE WHEN TG_OP='INSERT' THEN 1 ELSE -1 END WHERE room=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing wish count row'; END IF;
    RETURN NULL;
  END $$;
  CREATE OR REPLACE TRIGGER tally_shared_wishes AFTER INSERT OR DELETE ON shared_wishes
    FOR EACH ROW EXECUTE FUNCTION tally_shared_wishes();
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM room_sequence WHERE room=1 AND shared_wish_count=(SELECT count(*) FROM shared_wishes)) THEN
      RAISE EXCEPTION 'Wish count mismatch';
    END IF;
  END $$;`;

const fields = `id::text,kind,title,note,to_char(completed_on,'YYYY-MM-DD') AS "completedOn",memory_id::text AS "memoryId",revision`;
type WishRow = Wish & { removed: boolean; recordingId: string | null };
type Result = { wish: Wish | null; createdMemory?: boolean } | 'unauthorized' | 'conflict' | 'wish_limit' | 'memory_unavailable';

function publicWish(row: WishRow) {
  const { removed, recordingId: _recordingId, ...wish } = row;
  return { wish: removed ? null : wish };
}

async function read(tx: Transaction, id: string) {
  return (await tx.query<WishRow>(`SELECT ${fields},removed,recording_id::text AS "recordingId" FROM shared_wishes WHERE id=$1`, [id])).rows[0];
}

export function createWishes(db: PGlite) {
  return {
    async wishes() {
      return (await db.query<Wish>(`SELECT ${fields} FROM shared_wishes WHERE NOT removed ORDER BY created_at DESC,id DESC`)).rows;
    },
    async changeWish(digest: string, change: WishChange): Promise<Result> {
      return db.transaction(async tx => {
        if (!await lockSession(tx, digest)) return 'unauthorized';
        await lockRoom(tx);
        const { id, revision } = change;
        const row = await read(tx, id);
        if (!row) {
          if (change.action !== 'save' || revision !== 0) return 'conflict';
          const { rows: [{ count }] } = await tx.query<{ count: number }>('SELECT count(*)::int AS count FROM shared_wishes WHERE NOT removed');
          if (count >= WISH_LIMIT) return 'wish_limit';
          await tx.query('INSERT INTO shared_wishes(id,kind,title,note,revision) VALUES($1,$2,$3,$4,1)', [id, change.kind, change.title, change.note]);
          return publicWish(await read(tx, id));
        }
        if (row.removed) return change.action === 'remove' && row.revision === revision + 1 ? { wish: null } : 'conflict';
        if (row.revision === revision + 1) {
          if (change.action === 'save' && row.kind === change.kind && row.title === change.title && row.note === change.note ||
              change.action === 'complete' && row.completedOn === change.date || change.action === 'reopen' && row.completedOn === null)
            return publicWish(row);
          if (change.action === 'record' && row.recordingId === change.recordingId) {
            const memory = (await listMoments(tx)).find(item => item.id === row.memoryId);
            if (memory?.revision === 1 && memory.kind === 'memory' && memory.title === change.title && memory.date === change.date &&
                memory.body === change.body && JSON.stringify(memory.albumPhotoIds ?? []) === JSON.stringify(change.albumPhotoIds ?? []))
              return publicWish(row);
          }
        }
        if (revision < 1 || row.revision !== revision || revision === 2147483647) return 'conflict';
        switch (change.action) {
          case 'save':
            await tx.query('UPDATE shared_wishes SET kind=$2,title=$3,note=$4,revision=revision+1 WHERE id=$1', [id, change.kind, change.title, change.note]);
            break;
          case 'remove':
            await tx.query(`UPDATE shared_wishes SET removed=true,kind=NULL,title='',note='',completed_on=NULL,
              memory_id=NULL,recording_id=NULL,revision=revision+1 WHERE id=$1`, [id]);
            break;
          case 'complete':
            if (row.completedOn) return 'conflict';
            await tx.query('UPDATE shared_wishes SET completed_on=$2,revision=revision+1 WHERE id=$1', [id, change.date]);
            break;
          case 'reopen':
            if (!row.completedOn || row.memoryId) return 'conflict';
            await tx.query('UPDATE shared_wishes SET completed_on=NULL,revision=revision+1 WHERE id=$1', [id]);
            break;
          case 'record': {
            if (!row.completedOn || row.memoryId) return 'conflict';
            const memoryId = await saveMomentWithId(tx, wishMemory(change));
            if (!memoryId) return 'memory_unavailable';
            await tx.query('UPDATE shared_wishes SET memory_id=$2,recording_id=$3,revision=revision+1 WHERE id=$1', [id, memoryId, change.recordingId]);
            return { ...publicWish(await read(tx, id)), createdMemory: true };
          }
        }
        return publicWish(await read(tx, id));
      });
    },
  };
}
