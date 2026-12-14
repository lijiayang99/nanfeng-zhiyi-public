import type { PGlite } from '@electric-sql/pglite';
import { PAGE_SIZE } from '../../../packages/contracts/chat.ts';
import { validIdeaChange, type Idea, type IdeaChange } from '../../../packages/contracts/ideas.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

// Private to one identity. Old binaries export the full row and still fire the recall trigger.
export const ideaSchema = `
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS idea_revision_a integer;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS idea_revision_b integer;
  CREATE INDEX IF NOT EXISTS ideas_a ON messages(seq DESC) WHERE idea_revision_a%2=1 AND NOT recalled;
  CREATE INDEX IF NOT EXISTS ideas_b ON messages(seq DESC) WHERE idea_revision_b%2=1 AND NOT recalled;
  CREATE OR REPLACE FUNCTION clear_recalled_ideas() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    NEW.idea_revision_a := NULL;
    NEW.idea_revision_b := NULL;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER clear_recalled_ideas BEFORE UPDATE OF recalled ON messages
    FOR EACH ROW WHEN (NEW.recalled) EXECUTE FUNCTION clear_recalled_ideas();`;

function column(id:string){
  if (id==='a') return 'idea_revision_a';
  if (id==='b') return 'idea_revision_b';
  throw new Error('invalid_member');
}
type Row={seq:number; ideaRevision:number};
function state({seq,ideaRevision}:Row){
  return {seq,ideaRevision,marked:ideaRevision%2===1};
}
const select=(id:string)=>`SELECT seq, COALESCE(${column(id)},0) AS "ideaRevision"
  FROM messages WHERE seq=$1 AND NOT recalled`;

export function createIdeas(db:PGlite) {
  return {
    async ideaState(viewer:string,seq:number){
      const {rows:[row]}=await db.query<Row>(select(viewer),[seq]);
      return row && state(row);
    },
    async ideas(viewer:string,before:number|null){
      type Entry = Omit<Idea,'createdAt'|'marked'> & {createdAt:Date};
      const own=column(viewer);
      const {rows}=await db.query<Entry>(`SELECT seq, ${own} AS "ideaRevision", speaker_id AS "speakerId",
          origin, body_type AS "bodyType", created_at AS "createdAt",
          CASE WHEN body_type='text' THEN left(body,160) ELSE NULL END AS body
        FROM messages WHERE NOT recalled AND ${own}%2=1 AND ($1::integer IS NULL OR seq<$1)
        ORDER BY seq DESC LIMIT $2`,[before,PAGE_SIZE+1]);
      const items=rows.slice(0,PAGE_SIZE).map(row=>({...row,marked:true,createdAt:row.createdAt.toISOString()}));
      return {items,more:rows.length>PAGE_SIZE};
    },
    async changeIdea(digest:string,seq:number,input:IdeaChange) {
      return db.transaction(async tx=>{
        const id=await lockSession(tx,digest);
        if (id!=='a' && id!=='b') return 'unauthorized' as const;
        if (!validIdeaChange(input)) return 'invalid_idea' as const;
        await lockRoom(tx);
        const {rows:[row]}=await tx.query<Row>(select(id)+' FOR UPDATE',[seq]);
        if (!row) return 'not_found' as const;
        const current=state(row), revision=current.ideaRevision;
        if (current.marked===input.marked && (revision===input.ideaRevision || revision===input.ideaRevision+1))
          return {state:current,changed:false};
        if (revision!==input.ideaRevision || revision===2147483647) return 'conflict' as const;
        await tx.query(`UPDATE messages SET ${column(id)}=$2 WHERE seq=$1`,[seq,revision+1]);
        return {state:state({seq,ideaRevision:revision+1}),changed:true};
      });
    },
  };
}
