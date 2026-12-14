import type { PGlite, Transaction } from '@electric-sql/pglite';
import type { CallMedia, CallOutcome, Message } from '../../../packages/contracts/chat.ts';
import { lockRoom, nextSeq } from './room.ts';
import { readMessage } from './messages.ts';

export const callsSchema = `
  CREATE TABLE IF NOT EXISTS calls (
    id uuid PRIMARY KEY,
    caller_id text NOT NULL REFERENCES participants(id),
    callee_id text NOT NULL REFERENCES participants(id),
    media text NOT NULL CHECK (media IN ('audio', 'video')),
    phase text NOT NULL CHECK (phase IN ('ringing', 'active', 'ended')),
    outcome text CHECK (outcome IN ('answered', 'declined', 'missed', 'canceled', 'failed')),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    answered_at timestamptz,
    ended_at timestamptz,
    CHECK (caller_id <> callee_id)
  );`;

export type CallEventInput = {
  callId: string; callerId: string; media: CallMedia; outcome: CallOutcome; durationMs: number | null;
};

type Summary = Pick<CallEventInput, 'callId' | 'callerId' | 'media'>;

// The room sequence is locked before checking for a legacy event or taking
// the next number. Never overwrite a message that already owns this key.
async function record(tx: Transaction, input: CallEventInput) {
  const { callId, callerId, media, outcome, durationMs } = input;
  const { rows } = await tx.query<{ body: string | null }>(`SELECT
    CASE WHEN origin = 'system' AND body_type = 'call' THEN body END AS body
    FROM messages WHERE speaker_id = $1 AND client_message_id = $2`, [callerId, callId]);
  if (rows.length) {
    // Old releases could write the event despite a failed end transition.
    let previous: CallOutcome = outcome;
    if (rows[0].body) {
      try {
        const event = JSON.parse(rows[0].body);
        if (event.callId?.toLowerCase() === callId && event.media === media &&
            ['answered', 'declined', 'missed', 'canceled', 'failed'].includes(event.outcome)) previous = event.outcome;
      } catch { /* Preserve malformed legacy entries as-is. */ }
    }
    return { outcome: previous, message: null };
  }
  const seq = await nextSeq(tx);
  await tx.query(`INSERT INTO messages
    (seq, speaker_id, client_message_id, origin, body_type, body) VALUES ($1, $2, $3, 'system', 'call', $4)`,
    [seq, callerId, callId, JSON.stringify({ callId, media, outcome, durationMs })]);
  return { outcome, message: await readMessage(tx, seq) };
}

async function finish(tx: Transaction, input: CallEventInput) {
  const { outcome, message } = await record(tx, input);
  await tx.query(`UPDATE calls SET phase = 'ended', outcome = $2, ended_at = clock_timestamp()
    WHERE id = $1`, [input.callId, outcome]);
  return { message };
}

const pending = `SELECT id AS "callId", caller_id AS "callerId", media FROM calls WHERE phase IN ('ringing','active')`;

// Only run before accepting clients. No in-memory session or reconnect
// grace period can survive the previous single-instance process.
export async function recoverCalls(db: PGlite) {
  await db.transaction(async tx => {
    await lockRoom(tx);
    const { rows } = await tx.query<Summary>(pending + ' ORDER BY started_at, id FOR UPDATE');
    for (const row of rows) await finish(tx, { ...row, outcome: 'failed', durationMs: null });
  });
}

export function createCalls(db: PGlite) {
  return {
    async createCall(input: { callId: string; callerId: string; calleeId: string; media: CallMedia }) {
      // A replay must not start a second live session for a completed ID.
      await db.query(`INSERT INTO calls (id, caller_id, callee_id, media, phase)
        VALUES ($1, $2, $3, $4, 'ringing')`,
        [input.callId, input.callerId, input.calleeId, input.media]);
    },
    async markCallActive(callId: string) {
      await db.query(`UPDATE calls SET phase = 'active', answered_at = clock_timestamp()
        WHERE id = $1 AND phase = 'ringing'`, [callId]);
    },
    async endCall(callId: string, outcome: CallOutcome, durationMs: number | null = null) {
      return db.transaction(async tx => {
        await lockRoom(tx);
        const { rows } = await tx.query<Summary>(pending + ' AND id = $1 FOR UPDATE', [callId]);
        if (!rows.length) return null;
        return finish(tx, { ...rows[0], outcome, durationMs });
      });
    },
    async appendCallEvent(input: CallEventInput): Promise<Message | null> {
      return db.transaction(async tx => {
        await lockRoom(tx);
        return (await record(tx, input)).message;
      });
    },
  };
}
