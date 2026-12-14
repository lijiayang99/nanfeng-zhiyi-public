import { randomUUID } from 'node:crypto';
import type { Transaction } from '@electric-sql/pglite';
import { MAX_MOMENT_SOURCES } from '../../packages/contracts/album.ts';
import type { LampMemory } from './lamp.ts';
import {
  MOMENT_BODY_LIMIT, MOMENT_LIMIT, MOMENT_TITLE_LIMIT, parseMoment, validMomentVersion,
  type Moment, type MomentInput,
} from '../../packages/contracts/moments.ts';

type Database = Pick<Transaction, 'query'>;

export const momentsSchema = `
  -- Keep only the creation and record UUIDs after deletion, never the deleted text or links.
  CREATE TABLE IF NOT EXISTS moment_creations (id uuid PRIMARY KEY, moment_id uuid UNIQUE NOT NULL);
  CREATE TABLE IF NOT EXISTS moments (
    id uuid PRIMARY KEY,
    slot integer NOT NULL UNIQUE CHECK (slot BETWEEN 1 AND ${MOMENT_LIMIT}),
    date date NOT NULL CHECK (date BETWEEN DATE '1900-01-01' AND DATE '2199-12-31'),
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND ${MOMENT_TITLE_LIMIT}),
    body text NOT NULL CHECK (length(body) <= ${MOMENT_BODY_LIMIT}),
    kind text NOT NULL CHECK (kind IN ('day', 'memory')),
    share_ai boolean NOT NULL DEFAULT false CHECK (NOT share_ai OR kind = 'memory'),
    revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1)
  );
  ALTER TABLE moments ADD COLUMN IF NOT EXISTS source_seqs integer[]
    CHECK (source_seqs IS NULL OR (kind='memory' AND cardinality(source_seqs)<=9));
`;

export async function listLampMemories(db: Database) {
  const { rows } = await db.query<LampMemory>(`SELECT to_char(date, 'YYYY-MM-DD') AS date, title, body, kind, share_ai AS "shareAI"
    FROM moments WHERE kind='memory' AND share_ai ORDER BY date DESC, slot DESC`);
  return rows;
}

export async function listMoments(db: Database): Promise<Moment[]> {
  const { rows } = await db.query<Moment>(`SELECT id::text, to_char(date, 'YYYY-MM-DD') AS date, title, body,
    kind, share_ai AS "shareAI", revision, source_seqs AS "sourceSeqs",
    (SELECT array_agg(p.photo_id::text ORDER BY p.position) FROM moment_album_photos p WHERE p.moment_id=m.id) AS "albumPhotoIds"
    FROM moments m ORDER BY date DESC, slot DESC`);
  // Preserve stored order. Withdrawn sources are never returned, even to older clients.
  const ids = [...new Set(rows.flatMap(item=>item.sourceSeqs??[]))];
  const refs = new Map<number,{seq:number;photo:string|null}>();
  if (ids.length) {
    const valid = await db.query<{seq:number;photo:string|null}>(
      "SELECT seq, CASE WHEN body_type='image' THEN attachment_id::text END AS photo FROM messages WHERE seq = ANY($1::int[]) AND NOT recalled", [ids]);
    for(const link of valid.rows) refs.set(link.seq,link);
  }
  for (const item of rows) {
    if (!item.albumPhotoIds?.length) delete item.albumPhotoIds;
    if (!item.sourceSeqs?.length) { delete item.sourceSeqs;continue; }
    item.sourceSeqs=item.sourceSeqs.filter(n=>refs.has(n));
    item.sources=item.sourceSeqs.map(n=>refs.get(n)!);
  }
  return rows;
}

async function validSourceCount(tx: Database, item: MomentInput) {
  if (!item.id) return true;
  if (item.albumPhotoIds !== undefined && item.sourceSeqs !== undefined &&
      item.albumPhotoIds.length + item.sourceSeqs.length <= MAX_MOMENT_SOURCES) return true;
  const {rows:[old]} = await tx.query<{ messages: number; photos: number }>(`
    SELECT coalesce(cardinality(source_seqs),0) AS messages,
      (SELECT count(*)::int FROM moment_album_photos WHERE moment_id=m.id) AS photos
    FROM moments m WHERE id=$1`, [item.id]);
  // A rolled-back binary only knows its own nine chat links. Preserve any
  // existing combined count it left behind, and allow the user to reduce it.
  return !old || (item.sourceSeqs?.length ?? old.messages) + (item.albumPhotoIds?.length ?? old.photos)
    <= Math.max(MAX_MOMENT_SOURCES, old.messages + old.photos);
}

async function writeAlbumSources(tx: Database, id: string, photos: string[]) {
  await tx.query('DELETE FROM moment_album_photos WHERE moment_id=$1', [id]);
  if (photos.length) await tx.query(`INSERT INTO moment_album_photos(moment_id,photo_id,position)
    SELECT $1, photo, position FROM unnest($2::uuid[]) WITH ORDINALITY AS source(photo,position)`, [id,photos]);
}

export async function saveMoment(tx: Database, input: MomentInput, creationId?: string): Promise<boolean> {
  return !!await saveMomentWithId(tx, input, creationId);
}

export async function saveMomentWithId(tx: Database, input: MomentInput, creationId?: string): Promise<string | false> {
  const moment = parseMoment(input);
  if (!moment) return false;
  // An omitted field from an old client keeps links intact. [] explicitly detaches all.
  const links=moment.sourceSeqs;
  if (links?.length) {
    const valid=await tx.query('SELECT seq FROM messages WHERE seq = ANY($1::int[]) AND NOT recalled',[links]);
    if(valid.rows.length!==links.length)return false;
  }
  const photos = moment.albumPhotoIds;
  if (photos?.length) {
    const {rows} = await tx.query(`SELECT id FROM album_photos p
      WHERE id=ANY($1::uuid[]) AND (removed_at IS NULL OR EXISTS (
        SELECT 1 FROM moment_album_photos WHERE photo_id=p.id AND moment_id=$2::uuid
      ))`, [photos,moment.id??null]);
    if (rows.length !== photos.length) return false;
  }
  if (moment.kind === 'memory' && !await validSourceCount(tx, moment)) return false;
  const values = [moment.date, moment.title, moment.body, moment.kind, moment.shareAI];
  if (moment.id !== undefined) {
    const { rows } = await tx.query(`UPDATE moments SET date = $1, title = $2, body = $3,
      kind = $4, share_ai = $5,
      source_seqs = CASE WHEN $4='day' THEN NULL ELSE coalesce($8::int[],source_seqs) END, revision = revision + 1
      WHERE id = $6 AND revision = $7 AND revision < 2147483647 RETURNING id`,
    [...values, moment.id, moment.revision, links??null]);
    if (rows.length !== 1) return false;
    if (photos !== undefined) await writeAlbumSources(tx, moment.id, photos);
    return moment.id;
  }
  const { rows } = await tx.query<{id: string}>(`INSERT INTO moments (date, title, body, kind, share_ai, id, slot, source_seqs)
    SELECT $1::date, $2, $3, $4, $5::boolean, $6::uuid, free.slot, $7::int[]
    FROM generate_series(1, ${MOMENT_LIMIT}) AS free(slot)
    WHERE NOT EXISTS (SELECT 1 FROM moments WHERE moments.slot = free.slot)
    ORDER BY free.slot LIMIT 1
    ON CONFLICT (slot) DO NOTHING RETURNING id`, [...values, randomUUID(),links??null]);
  if (rows.length !== 1) return false;
  if (creationId) await tx.query('INSERT INTO moment_creations (id,moment_id) VALUES ($1,$2)', [creationId,rows[0].id]);
  if (photos?.length) await writeAlbumSources(tx, rows[0].id, photos);
  return rows[0].id;
}

export async function removeMoment(tx: Database, id: string, revision: number): Promise<boolean> {
  if (!validMomentVersion(id, revision)) return false;
  const { rows } = await tx.query('DELETE FROM moments WHERE id = $1 AND revision = $2 RETURNING id', [id, revision]);
  return rows.length === 1;
}
