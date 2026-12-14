import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  historyDate, PAGE_SIZE, type Attachment, type Message, type MessagePage, type HistoryFilter, type HistorySearch,
  type ReplyPolicy,
} from '../../../packages/contracts/chat.ts';
import {clipData} from './videos.ts';
import { learn } from '../lamp.ts';
import { onHumanMessage, type ReplyJob } from '../duty.ts';
import { bindUpload, lockUpload, removeUpload } from './attachments.ts';
import { lockSession } from './accounts.ts';
import { lockRoom, nextSeq } from './room.ts';

export const messagesSchema = `
  CREATE TABLE IF NOT EXISTS messages (
    seq integer PRIMARY KEY,
    speaker_id text NOT NULL REFERENCES participants(id),
    client_message_id uuid NOT NULL,
    origin text NOT NULL CHECK (origin IN ('human', 'ai', 'system')),
    body_type text NOT NULL CHECK (body_type IN ('text', 'image', 'audio', 'call')),
    body text,
    attachment_id uuid UNIQUE REFERENCES attachments(id),
    reply_policy text NOT NULL DEFAULT 'allow-ai' CHECK (reply_policy IN ('allow-ai', 'human-only')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (speaker_id, client_message_id),
    CHECK (
      (body_type = 'text' AND body IS NOT NULL AND length(body) BETWEEN 1 AND 2000 AND attachment_id IS NULL)
      OR (body_type IN ('image', 'audio') AND body IS NULL AND attachment_id IS NOT NULL)
      OR (body_type = 'call' AND body IS NOT NULL AND length(body) <= 2000 AND attachment_id IS NULL)
    )
  );
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS recalled boolean NOT NULL DEFAULT false;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_by_peer boolean NOT NULL DEFAULT false;
  CREATE INDEX IF NOT EXISTS recalled_seqs ON messages(seq) WHERE recalled;
  CREATE INDEX IF NOT EXISTS visible_message_dates ON messages(created_at) WHERE NOT recalled;
  CREATE INDEX IF NOT EXISTS message_context_dates ON messages(created_at, seq);
  CREATE INDEX IF NOT EXISTS album_seqs ON messages(seq) WHERE body_type = 'image' AND NOT recalled;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to_seq integer REFERENCES messages(seq);
  CREATE UNIQUE INDEX IF NOT EXISTS one_ai_reply ON messages(reply_to_seq) WHERE origin = 'ai';
  CREATE TABLE IF NOT EXISTS favorites (
    user_id text NOT NULL REFERENCES participants(id),
    message_seq integer NOT NULL REFERENCES messages(seq),
    PRIMARY KEY(user_id, message_seq)
  );`;

const MESSAGE_FIELDS = `m.seq, m.clip_id, m.clip_data, m.recalled, m.read_by_peer AS "readByPeer", m.speaker_id AS "speakerId", m.client_message_id AS "clientMessageId",
  m.reply_policy AS "replyPolicy", m.reply_to_seq AS "replyToSeq",
  m.origin, m.body_type AS "bodyType", m.body, m.created_at AS "createdAt",
  a.id AS "attachmentId", a.kind AS "attachmentKind", a.mime AS "attachmentMime",
  a.bytes AS "attachmentBytes", a.width AS "attachmentWidth", a.height AS "attachmentHeight"`;
const MESSAGE_JOIN = 'FROM messages m LEFT JOIN attachments a ON a.id = m.attachment_id';

type MessageRow = {
  clip_id:string|null; clip_data:string|null;
  recalled: boolean; readByPeer: boolean;
  replyPolicy: ReplyPolicy; replyToSeq: number | null; favorite?: boolean;
  seq: number; speakerId: string; clientMessageId: string; origin: Message['origin'];
  bodyType: Message['bodyType']; body: string | null; createdAt: Date;
  attachmentId: string | null; attachmentKind: Attachment['kind'] | null; attachmentMime: string | null;
  attachmentBytes: number | null; attachmentWidth: number | null; attachmentHeight: number | null;
};
function toMessage(row: MessageRow): Message {
  const data=!row.recalled&&row.clip_id?clipData(row.clip_data):undefined;
  return {
    ...(data&&row.clip_id ? {clip:{id:row.clip_id,width:data.width,height:data.height,durationMs:data.durationMs,hasAudio:data.hasAudio}} : {}),
    seq: row.seq,
    speakerId: row.speakerId,
    clientMessageId: row.clientMessageId,
    origin: row.origin,
    bodyType: row.bodyType,
    body: row.recalled ? null : row.body,
    recalled: row.recalled,
    readByPeer: row.readByPeer,
    attachment: row.attachmentId ? {
      id: row.attachmentId, kind: row.attachmentKind!, mime: row.attachmentMime!,
      bytes: row.attachmentBytes!, width: row.attachmentWidth, height: row.attachmentHeight,
    } : null,
    createdAt: row.createdAt.toISOString(),
    replyPolicy: row.replyPolicy,
    favorite: row.favorite,
  };
}

type Reader = Pick<Transaction, 'query'>;
async function withReplies(db: Reader, rows: MessageRow[]): Promise<Message[]> {
  const ids = [...new Set(rows.flatMap(row => row.replyToSeq ? [row.replyToSeq] : []))];
  const refs = new Map<number, Message>();
  if (ids.length) {
    const result = await db.query<MessageRow>(`SELECT ${MESSAGE_FIELDS} ${MESSAGE_JOIN} WHERE m.seq = ANY($1::integer[])`, [ids]);
    for (const ref of result.rows) refs.set(ref.seq, toMessage(ref));
  }
  return rows.map(row => ({ ...toMessage(row), replyTo: row.replyToSeq ? refs.get(row.replyToSeq) ?? null : null }));
}
export async function readMessage(db: Reader, seq: number) {
  const { rows } = await db.query<MessageRow>(`SELECT ${MESSAGE_FIELDS} ${MESSAGE_JOIN} WHERE m.seq = $1`, [seq]);
  return (await withReplies(db, rows))[0];
}

export async function readContextMessages(db: Reader, seqs: number[], viewer: string) {
  if (!seqs.length) return [];
  const { rows } = await db.query<MessageRow>(`SELECT ${MESSAGE_FIELDS}, f.user_id IS NOT NULL AS favorite
    ${MESSAGE_JOIN} LEFT JOIN favorites f ON f.message_seq = m.seq AND f.user_id = $2
    WHERE m.seq = ANY($1::integer[])`, [seqs, viewer]);
  return withReplies(db, rows);
}

export type HumanMessageInput = ({ text: string; attachmentId: null } | { text: null; attachmentId: string }) &
  { replyToSeq?: number | null; replyPolicy?: ReplyPolicy };
export type WriteResult =
  | { kind: 'inserted' | 'existing'; message: Message; job?: ReplyJob }
  | { error: 'unauthorized' | 'invalid_attachment' | 'invalid_reply' | 'client_id_conflict' };

export function createMessages(db: PGlite, now: () => number) {
  return {
    async publishedVideo(seq:number){
      return readMessage(db,seq);
    },
    async history(after: number | null, before: number | null, viewer?: string, q = '', filter?: HistoryFilter,
      search: HistorySearch = {}): Promise<MessagePage> {
      const forward = after !== null;
      const cursor = after ?? before;
      const { date, fromTime, toTime, speakerId, bodyType } = search;
      const calendar = date && historyDate(date);
      const values: (string | number | null)[] = [viewer ?? null, PAGE_SIZE + 1];
      const where: string[] = [];
      const bind = (value: string | number) => '$' + values.push(value);
      if (cursor !== null) where.push(`m.seq ${forward ? '>' : '<'} ${bind(cursor)}`);
      // Keep withdrawal placeholders in unfiltered turn-by-turn history.
      if (filter || q || calendar || fromTime || toTime || speakerId || bodyType) where.push('NOT m.recalled');
      if (filter === 'images') where.push("m.body_type = 'image'");
      if (filter === 'favorites') where.push('f.user_id IS NOT NULL');
      if (q) where.push(`m.body_type = 'text' AND strpos(lower(m.body), lower(${bind(q)})) > 0`);
      if (speakerId) where.push(`m.speaker_id = ${bind(speakerId)}`);
      if (bodyType) where.push(`m.body_type = ${bind(bodyType)}`);
      if (calendar) {
        const start = bind(calendar.start) + '::timestamp';
        const end = `(${start} + interval '${calendar.period}')`;
        // Compare raw timestamps so the date index remains usable.
        where.push(`m.created_at >= (${start} AT TIME ZONE INTERVAL '+08:00')`);
        where.push(`m.created_at < (${end} AT TIME ZONE INTERVAL '+08:00')`);
      }
      const localTime = "(m.created_at AT TIME ZONE INTERVAL '+08:00')::time";
      if (fromTime) where.push(`${localTime} >= ${bind(fromTime)}::time`);
      if (toTime && toTime !== '23:59') where.push(`${localTime} < (${bind(toTime)}::time + interval '1 minute')`);
      const { rows } = await db.query<MessageRow>(`SELECT ${MESSAGE_FIELDS}, f.user_id IS NOT NULL AS favorite
        ${MESSAGE_JOIN} LEFT JOIN favorites f ON f.message_seq = m.seq AND f.user_id = $1
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY m.seq ${forward ? 'ASC' : 'DESC'} LIMIT $2`, values);
      const page = await withReplies(db, rows.slice(0, PAGE_SIZE));
      return { messages: forward ? page : page.reverse(), more: rows.length > PAGE_SIZE };
    },
    // With two participants the only possible reader is the other account.
    // No device, timestamp or reading history is needed.
    async markRead(digest: string, seqs: number[]) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return null;
        const { rows } = await tx.query<{seq:number}>(`UPDATE messages SET read_by_peer = true
          WHERE seq = ANY($1::integer[]) AND speaker_id <> $2 AND origin <> 'system'
          AND NOT recalled AND NOT read_by_peer RETURNING seq`, [seqs, id]);
        return rows.map(row => row.seq);
      });
    },
    async favoriteStatus(id:string,seqs:number[]){
      const {rows}=await db.query<{seq:number}>('SELECT message_seq AS seq FROM favorites WHERE user_id=$1 AND message_seq=ANY($2::int[])',[id,seqs]);
      return rows.map(row=>row.seq);
    },
    async readStatus(seqs: number[]) {
      const {rows} = await db.query<{seq:number}>(
        'SELECT seq FROM messages WHERE seq = ANY($1::integer[]) AND read_by_peer AND NOT recalled', [seqs]);
      return rows.map(row => row.seq);
    },
    async recalls() {
      const { rows } = await db.query<{seq:number}>('SELECT seq FROM messages WHERE recalled');
      return rows.map(row => row.seq);
    },
    async recall(digest: string, seq: number) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return 'unauthorized' as const;
        await lockRoom(tx);
        const { rows: [row] } = await tx.query<{recalled: boolean; clip_id:string|null; attachment_id: string | null}>(
          "SELECT recalled, clip_id, attachment_id FROM messages WHERE seq=$1 AND speaker_id=$2 AND origin IN ('human','ai') AND body_type <> 'call'",
          [seq, id]);
        if (!row) return 'forbidden' as const;
        if (row.recalled) return { changed: false, key: null };
        // Replace the contents, keeping a valid text row for older database constraints.
        await tx.query(`UPDATE messages SET recalled=true, read_by_peer=false, body_type='text', body='消息已撤回',
          attachment_id=NULL, reply_to_seq=NULL, reply_policy='human-only' WHERE seq=$1`, [seq]);
        await tx.query('DELETE FROM favorites WHERE message_seq=$1', [seq]);
        const key = row.attachment_id ? await removeUpload(tx, row.attachment_id) : null;
        return { changed: true, key, ...(row.clip_id ? {clipId:row.clip_id} : {}) };
      });
    },
    async favorite(digest: string, seq: number, favorite: boolean) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return 'unauthorized';
        await lockRoom(tx);
        if (!(await tx.query('SELECT 1 FROM messages WHERE seq = $1 AND NOT recalled', [seq])).rows.length) return 'not_found';
        await tx.query(favorite
          ? 'INSERT INTO favorites(user_id, message_seq) VALUES ($1, $2) ON CONFLICT DO NOTHING'
          : 'DELETE FROM favorites WHERE user_id = $1 AND message_seq = $2', [id, seq]);
        return 'ok';
      });
    },
    async write(digest: string, clientId: string, input: HumanMessageInput): Promise<WriteResult> {
      return db.transaction(async (tx) => {
        const user = await lockSession(tx, digest);
        if (!user) return { error: 'unauthorized' } as const;
        await lockRoom(tx);
        const replyToSeq = input.replyToSeq ?? null;
        const replyPolicy = input.replyPolicy ?? 'allow-ai';
        const { rows: [existing] } = await tx.query<MessageRow>(`SELECT ${MESSAGE_FIELDS}, f.user_id IS NOT NULL AS favorite
          ${MESSAGE_JOIN} LEFT JOIN favorites f ON f.message_seq = m.seq AND f.user_id = $1
          WHERE m.speaker_id = $1 AND m.client_message_id = $2`, [user, clientId]);
        if (existing) {
          if (existing.recalled) return { kind: 'existing', message: toMessage(existing) } as const;
          const same = !existing.clip_id && existing.origin === 'human' && existing.replyToSeq === replyToSeq &&
            existing.replyPolicy === replyPolicy && existing.attachmentId === input.attachmentId && existing.body === input.text;
          return same ? { kind: 'existing', message: (await withReplies(tx, [existing]))[0] } as const
            : { error: 'client_id_conflict' } as const;
        }
        if (replyToSeq !== null && !(await tx.query('SELECT 1 FROM messages WHERE seq = $1 AND NOT recalled', [replyToSeq])).rows.length) {
          return { error: 'invalid_reply' } as const;
        }
        let bodyType: Message['bodyType'] = 'text';
        if (input.attachmentId) {
          const kind = await lockUpload(tx, input.attachmentId, user);
          if (!kind) return { error: 'invalid_attachment' } as const;
          bodyType = kind;
        }
        const seq = await nextSeq(tx);
        await tx.query(`INSERT INTO messages (seq, speaker_id, client_message_id, origin, body_type, body, attachment_id, reply_to_seq, reply_policy)
          VALUES ($1, $2, $3, 'human', $4, $5, $6, $7, $8)`,
          [seq, user, clientId, bodyType, input.text, input.attachmentId, replyToSeq, replyPolicy]);
        if (input.attachmentId) {
          await bindUpload(tx, input.attachmentId, seq);
        }
        if (input.text && replyPolicy === 'allow-ai') await learn(tx,user,input.text);
        const duty = await onHumanMessage(tx, user, seq, replyPolicy, now());
        return { kind: 'inserted', message: await readMessage(tx, seq), ...duty } as const;
      });
    },
  };
}
