import type { PGlite, Transaction } from '@electric-sql/pglite';
import type { ArchiveEntry } from '../../../packages/contracts/archive.ts';
import type { ContextDirection, ContextPage, ContextRow, ContextTarget } from '../../../packages/contracts/context.ts';
import { readContextMessages } from './messages.ts';

type NativeKey = { kind: 'message'; seq: number; stamp: string; micros: string; recalled: boolean };
type ArchiveKey = { kind: 'archive'; id: string; at: number; ordinal: number; bytes: number };
type Key = NativeKey | ArchiveKey;
type Direction = Exclude<ContextDirection, 'around'>;
const nativeFields = `seq, created_at::text AS stamp, (extract(epoch FROM created_at) * 1000000)::bigint::text AS micros, recalled`;
const archiveFields = `e.id,e.at::double precision,e.ordinal::double precision,coalesce(octet_length(e.body),octet_length(e.image)) AS bytes`;
const archiveTable = `archive_entries e JOIN archive_batches b ON b.id=e.batch_id`;
const pageLength = 16;
const archiveBudget = 768 * 1024;
const pgEarliestMs = -210866803200000;

async function findKey(tx: Transaction, target: ContextTarget): Promise<Key | undefined> {
  if (target.kind === 'message') {
    const { rows: [row] } = await tx.query<Omit<NativeKey, 'kind'>>(`SELECT ${nativeFields} FROM messages WHERE seq=$1`, [target.seq]);
    return row && { kind: 'message', ...row };
  }
  const { rows: [row] } = await tx.query<Omit<ArchiveKey, 'kind'>>(`SELECT ${archiveFields} FROM ${archiveTable}
    WHERE e.id=$1 AND NOT b.hidden`, [target.id]);
  return row && { kind: 'archive', ...row };
}

function keyTime(key: Key) {
  return key.kind === 'message' ? BigInt(key.micros) : BigInt(key.at) * 1000n;
}

function compare(a: Key, b: Key) {
  const difference = keyTime(a) - keyTime(b);
  if (difference) return difference < 0n ? -1 : 1;
  if (a.kind === 'message') return b.kind === 'message' ? a.seq - b.seq : 1;
  if (b.kind === 'message') return -1;
  return a.ordinal - b.ordinal || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
}

function archiveMinute(key: NativeKey) {
  const micros = keyTime(key), minute = 60_000_000n;
  return Number((micros - (micros % minute + minute) % minute) / 1000n);
}

async function neighbors(tx: Transaction, edge: Key, direction: Direction) {
  const before = direction === 'before';
  const op = before ? '<' : '>';
  const order = before ? 'DESC' : 'ASC';
  const nativeCondition = edge.kind === 'message' ? `(created_at,seq) ${op} ($1::timestamptz,$2::int)`
    : edge.at < pgEarliestMs ? (before ? 'false' : 'true')
    : `created_at ${before ? '<' : '>='} to_timestamp($1::double precision / 1000)`;
  const nativeArgs = edge.kind === 'message' ? [edge.stamp, edge.seq] : edge.at < pgEarliestMs ? [] : [edge.at];
  const native = await tx.query<Omit<NativeKey, 'kind'>>(`SELECT ${nativeFields} FROM messages WHERE ${nativeCondition}
    ORDER BY created_at ${order}, seq ${order} LIMIT ${pageLength + 1}`, nativeArgs);
  const archiveCondition = edge.kind === 'archive' ? `(e.at,e.ordinal,e.id) ${op} ($1::bigint,$2::bigint,$3::text)`
    : `e.at ${before ? '<=' : '>'} $1::bigint`;
  const archiveArgs = edge.kind === 'archive' ? [edge.at, edge.ordinal, edge.id] : [archiveMinute(edge)];
  const archive = await tx.query<Omit<ArchiveKey, 'kind'>>(`SELECT ${archiveFields} FROM ${archiveTable}
    WHERE NOT b.hidden AND ${archiveCondition} ORDER BY e.at ${order},e.ordinal ${order},e.id ${order} LIMIT ${pageLength + 1}`, archiveArgs);
  const candidates: Key[] = [...native.rows.map(row => ({ kind: 'message' as const, ...row })),
    ...archive.rows.map(row => ({ kind: 'archive' as const, ...row }))];
  candidates.sort(before ? (a, b) => compare(b, a) : compare);
  const keys: Key[] = [];
  let bytes = 0;
  for (const key of candidates) {
    if (key.kind === 'archive') bytes += key.bytes;
    if (keys.length >= pageLength || bytes > archiveBudget) break;
    keys.push(key);
  }
  if (before) keys.reverse();
  return { keys, more: keys.length < candidates.length };
}

export function createMessageContext(db: PGlite) {
  return {
    async messageContext(viewer: string, target: ContextTarget, direction: ContextDirection): Promise<ContextPage | 'missing' | 'recalled'> {
      return db.transaction(async tx => {
        const edge = await findKey(tx, target);
        if (!edge) return 'missing';
        if (direction === 'around' && edge.kind === 'message' && edge.recalled) return 'recalled';
        const older = direction !== 'after' ? await neighbors(tx, edge, 'before') : { keys: [], more: false };
        const newer = direction !== 'before' ? await neighbors(tx, edge, 'after') : { keys: [], more: false };
        const keys = [...older.keys, ...(direction === 'around' ? [edge] : []), ...newer.keys];
        const seqs = keys.flatMap(key => key.kind === 'message' ? [key.seq] : []);
        const ids = keys.flatMap(key => key.kind === 'archive' ? [key.id] : []);
        const messages = new Map((await readContextMessages(tx, seqs, viewer)).map(row => [row.seq, row]));
        const entries = new Map<string, ArchiveEntry>();
        if (ids.length) {
          const { rows } = await tx.query<ArchiveEntry>(`SELECT id,speaker_id AS "speakerId",at::double precision,
            ordinal::double precision,body AS text,image,show_time AS "showTime" FROM archive_entries WHERE id=ANY($1::text[])`, [ids]);
          for (const row of rows) entries.set(row.id, row);
        }
        const rows: ContextRow[] = keys.map(key => key.kind === 'message'
          ? { kind: 'message', message: messages.get(key.seq)! }
          : { kind: 'archive', entry: entries.get(key.id)! });
        return { rows, older: older.more, newer: newer.more };
      });
    },
  };
}
