import type { PGlite, Transaction } from '@electric-sql/pglite';
import { MAX_TEXT_LENGTH, type Message } from '../../../packages/contracts/chat.ts';
import { mayPublish, type LampProfile } from '../../../packages/contracts/duty.ts';
import { dutyView, localReply, startOfflineDuty, updateDuty, type DutyUpdate, type ReplyJob } from '../duty.ts';
import { emptyVoice, memories, type Generate, type LampInput } from '../lamp.ts';
import { listLampMemories } from '../moments.ts';
import { lockSession } from './accounts.ts';
import { lockRoom, nextSeq } from './room.ts';
import { readMessage } from './messages.ts';

export const dutySchema = `
  CREATE TABLE IF NOT EXISTS duty_states (
    id text PRIMARY KEY REFERENCES participants(id),
    active boolean NOT NULL DEFAULT false,
    expires_at timestamptz,
    duty_version integer NOT NULL DEFAULT 0
  );
  ALTER TABLE duty_states ADD COLUMN IF NOT EXISTS offline_since timestamptz;
  ALTER TABLE duty_states ADD COLUMN IF NOT EXISTS note text NOT NULL DEFAULT '' CHECK (length(note) <= 200);
  ALTER TABLE duty_states ADD COLUMN IF NOT EXISTS nickname text NOT NULL DEFAULT '';
  ALTER TABLE duty_states ADD COLUMN IF NOT EXISTS learning boolean NOT NULL DEFAULT false;
  ALTER TABLE duty_states ADD COLUMN IF NOT EXISTS voice jsonb NOT NULL DEFAULT '{"count":0,"length":0,"tails":{}}';
  -- A rollback binary does not know about the room switch. Keep it from
  -- reactivating either lamp, even on the legacy offline timer path.
  CREATE OR REPLACE FUNCTION respect_lamp_pause() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.active AND (SELECT lamp_paused FROM room_sequence WHERE room=1) THEN
      NEW.active := false;
      NEW.expires_at := NULL;
    END IF;
    RETURN NEW;
  END $$;
  CREATE OR REPLACE TRIGGER respect_lamp_pause BEFORE INSERT OR UPDATE OF active ON duty_states
    FOR EACH ROW EXECUTE FUNCTION respect_lamp_pause();
  INSERT INTO duty_states(id) SELECT id FROM participants ON CONFLICT DO NOTHING;`;

async function eligibleTrigger(tx: Transaction, job: ReplyJob) {
  const { rows: [trigger] } = await tx.query<{ text: string | null }>(`
    SELECT CASE WHEN body_type = 'text' THEN body END AS text
    FROM messages WHERE seq = $1 AND NOT recalled AND speaker_id <> $2
    AND origin = 'human' AND reply_policy = 'allow-ai'
    AND NOT EXISTS (SELECT 1 FROM messages WHERE reply_to_seq = $1 AND origin = 'ai')
    AND NOT EXISTS (SELECT 1 FROM messages WHERE seq > $1 AND speaker_id <> $2
      AND origin = 'human' AND reply_policy = 'allow-ai')`, [job.trigger, job.owner]);
  return trigger;
}

async function fallbackReply(tx: Transaction, job: ReplyJob, note: string | undefined) {
  const reply = localReply(note);
  if (note) return reply;
  const recentConversationStart = job.trigger - 20;
  const { rows: [last] } = await tx.query<{ same: boolean }>(`
    SELECT body = $2 AS same FROM messages
    WHERE speaker_id = $1 AND origin = 'ai' AND NOT recalled AND seq >= $3
    ORDER BY seq DESC LIMIT 1`, [job.owner, reply, recentConversationStart]);
  return last?.same ? '小灯替你把这条留言留在这里，等本人回来接着聊。' : reply;
}

export function createDuty(db: PGlite, now: () => number, generate?: Generate) {
  const publishing = new Set<number>();

  async function runReply(job: ReplyJob, signal: AbortSignal): Promise<Message | null> {
    let generated: string | null = null;
    if (generate) {
      // Read the eligible trigger and permissions together, then release the room before calling the model.
      const prepared = await db.transaction(async tx => {
        await lockRoom(tx);
        if (signal.aborted) return null;
        const trigger = await eligibleTrigger(tx, job);
        if (!trigger) return null;
        const { self, state } = await dutyView(tx, job.owner, now());
        if (!mayPublish(self, job, now())) return null;
        if (trigger.text === null) return { self, input: null };
        const input: LampInput = {
          text: trigger.text,
          nickname: state.profile.nickname,
          style: state.style,
          memories: memories(await listLampMemories(tx), trigger.text),
        };
        return { self, input };
      });
      if (!prepared || signal.aborted || !mayPublish(prepared.self, job, now())) return null;
      if (prepared.input) {
        try { generated = await generate(prepared.input, signal); }
        catch { /* Quota, timeout and connectivity failures use the owner's note. */ }
      }
    }
    if (signal.aborted) return null;
    return db.transaction(async tx => {
      await lockRoom(tx);
      if (signal.aborted || !await eligibleTrigger(tx, job)) return null;
      const { self, state } = await dutyView(tx, job.owner, now());
      if (!mayPublish(self, job, now())) return null;
      const body = generated || await fallbackReply(tx, job, state.note);
      if (!body.trim() || body.length > MAX_TEXT_LENGTH || !body.isWellFormed() || body.includes('\0')) return null;
      if (signal.aborted || !mayPublish(self, job, now())) return null;
      const seq = await nextSeq(tx);
      await tx.query(`INSERT INTO messages (seq, speaker_id, client_message_id, origin, body_type, body, reply_to_seq)
        VALUES ($1, $2, $3, 'ai', 'text', $4, $5)`, [seq, job.owner, crypto.randomUUID(), body, job.trigger]);
      return readMessage(tx, seq);
    });
  }

  return {
    async profile(digest:string, input: LampProfile) {
      return db.transaction(async tx=>{
        const id=await lockSession(tx,digest);
        if (!id) return null;
        await lockRoom(tx);
        const updated = await tx.query(`UPDATE duty_states SET nickname=$2, learning=$3,
          voice=CASE WHEN $3 THEN voice ELSE $4::jsonb END, duty_version=duty_version+1
          WHERE id=$1 AND duty_version=$5 RETURNING id`,
          [id,input.nickname,input.learning,JSON.stringify(emptyVoice()),input.revision]);
        if (!updated.rows.length) return 'conflict' as const;
        return (await dutyView(tx,id,now())).state;
      });
    },
    // Only the last device disconnects the account. Keep the original start
    // through restarts and other devices repeatedly checking peer presence.
    async offlineSince(id: string) {
      const { rows } = await db.query<{offline_since: Date}>(`UPDATE duty_states
        SET offline_since = COALESCE(offline_since, $2) WHERE id = $1 RETURNING offline_since`, [id, new Date(now())]);
      return rows[0]?.offline_since.getTime();
    },
    async backOnline(id: string) {
      return db.transaction(async tx => {
        await lockRoom(tx);
        const { rows: [previous] } = await tx.query<{ active: boolean }>(
          'SELECT active FROM duty_states WHERE id = $1', [id]);
        await tx.query(`UPDATE duty_states SET offline_since = NULL,
          active = false, expires_at = NULL, duty_version = duty_version + 1
          WHERE id = $1 AND (active OR offline_since IS NOT NULL)`, [id]);
        return previous?.active === true;
      });
    },
    async startOffline(id: string, stillOffline: () => boolean) {
      return db.transaction(async tx => {
        await lockRoom(tx);
        return stillOffline() && await startOfflineDuty(tx, id, now());
      });
    },
    async dutyDeadlines() {
      return (await db.query<{ id: string; expires_at: Date }>(`SELECT id, expires_at FROM duty_states
        WHERE active AND expires_at > clock_timestamp()`)).rows;
    },
    async duty(id: string) {
      return (await dutyView(db, id, now())).state;
    },
    async pauseDuty(digest: string, paused: boolean, revision: number) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return 'unauthorized' as const;
        await lockRoom(tx);
        const updated = await tx.query(`UPDATE room_sequence
          SET lamp_paused=$1, pause_revision=pause_revision+1
          WHERE room=1 AND pause_revision=$2 AND lamp_paused<>$1 RETURNING room`, [paused, revision]);
        if (!updated.rows.length) return 'conflict' as const;
        // Invalidate both queued and in-flight generations, even after a fast resume.
        await tx.exec('UPDATE duty_states SET active=false, expires_at=NULL, duty_version=duty_version+1');
        return (await dutyView(tx,id,now())).state;
      });
    },
    async changeDuty(digest: string, change: DutyUpdate) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return { error: 'unauthorized' } as const;
        await lockRoom(tx);
        return updateDuty(tx, id, change, now());
      });
    },
    async publishReply(job: ReplyJob, signal = new AbortController().signal): Promise<Message | null> {
      if (signal.aborted || publishing.has(job.trigger)) return null;
      publishing.add(job.trigger);
      try { return await runReply(job, signal); }
      finally { publishing.delete(job.trigger); }
    },
  };
}
