import type { PGlite } from '@electric-sql/pglite';
import { PAGE_SIZE } from '../../../packages/contracts/chat.ts';
import {
  validTreasureChange, type Treasure, type TreasureChange, type TreasureMember, type TreasureState,
} from '../../../packages/contracts/treasures.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

// Live rollback binaries still export the full message row and fire this trigger.
// No private favorite, text, media or quoted message is copied into this field.
export const treasureSchema = `
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS treasures jsonb;
  CREATE INDEX IF NOT EXISTS treasure_messages ON messages(seq DESC)
    WHERE treasures IS NOT NULL AND NOT recalled;
  CREATE OR REPLACE FUNCTION clear_recalled_treasures() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    NEW.treasures := NULL;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER clear_recalled_treasures BEFORE UPDATE OF recalled ON messages
    FOR EACH ROW WHEN (NEW.recalled) EXECUTE FUNCTION clear_recalled_treasures();`;

const members = ['a','b'] as const;
type Marks = Partial<Record<TreasureMember,TreasureChange>>;
type Row = { seq:number; treasures:Marks | null };
export function validTreasureMarks(value:unknown): value is Marks {
  if (!value || typeof value!=='object' || !Object.keys(value).length) return false;
  return Object.entries(value).every(([id,mark])=>(id==='a'||id==='b') &&
    validTreasureChange(mark) && mark.treasureRevision>0 && mark.shared===(mark.treasureRevision%2===1));
}
function state({seq,treasures}:Row, viewer:string):TreasureState {
  if (viewer!=='a' && viewer!=='b') throw new Error('invalid_member');
  return { seq, sharedBy:members.filter(id=>treasures?.[id]?.shared),
    treasureRevision:treasures?.[viewer]?.treasureRevision ?? 0 };
}
const selected = 'SELECT seq, treasures FROM messages WHERE seq=$1 AND NOT recalled';

export function createTreasures(db:PGlite) {
  return {
    async treasureState(viewer:string, seq:number) {
      const {rows:[row]}=await db.query<Row>(selected,[seq]);
      return row && state(row,viewer);
    },
    async treasures(viewer:string,before:number|null) {
      type Entry = Row & Omit<Treasure,keyof TreasureState|'createdAt'> & {createdAt:Date};
      const {rows}=await db.query<Entry>(`SELECT seq, treasures, speaker_id AS "speakerId",
          origin, body_type AS "bodyType", created_at AS "createdAt",
          CASE WHEN body_type='text' THEN left(body,240) ELSE NULL END AS body
        FROM messages WHERE NOT recalled AND treasures IS NOT NULL
          AND (treasures @> '{"a":{"shared":true}}' OR treasures @> '{"b":{"shared":true}}')
          AND ($1::integer IS NULL OR seq<$1)
        ORDER BY seq DESC LIMIT $2`,[before,PAGE_SIZE+1]);
      const items=rows.slice(0,PAGE_SIZE).map(({seq,treasures,...entry})=>({
        ...entry,createdAt:entry.createdAt.toISOString(),...state({seq,treasures},viewer),
      }));
      return {items,more:rows.length>PAGE_SIZE};
    },
    async changeTreasure(digest:string,seq:number,input:TreasureChange) {
      return db.transaction(async tx=>{
        const id=await lockSession(tx,digest);
        if (id!=='a' && id!=='b') return 'unauthorized' as const;
        if (!validTreasureChange(input)) return 'invalid_treasure' as const;
        await lockRoom(tx);
        const {rows:[row]}=await tx.query<Row>(selected+' FOR UPDATE',[seq]);
        if (!row) return 'not_found' as const;
        const current=state(row,id);
        const same=current.sharedBy.includes(id)===input.shared;
        const revision=current.treasureRevision;
        if (same && (revision===input.treasureRevision || revision===input.treasureRevision+1))
          return {state:current,changed:false};
        if (revision!==input.treasureRevision || revision===2147483647) return 'conflict' as const;
        const treasures={...row.treasures,[id]:{shared:input.shared,treasureRevision:revision+1}};
        await tx.query('UPDATE messages SET treasures=$2::jsonb WHERE seq=$1',[seq,JSON.stringify(treasures)]);
        return {state:state({seq,treasures},id),changed:true};
      });
    },
  };
}
