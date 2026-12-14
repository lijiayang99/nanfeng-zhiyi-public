import type { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import {
  ARCHIVE_DATE_LIMIT, ARCHIVE_DAY_PAGE_LIMIT, ARCHIVE_IMAGE_MAX_BYTES, ARCHIVE_IMPORT_MAX_BYTES, ARCHIVE_IMPORT_MAX_ENTRIES,
  ARCHIVE_MINUTE_MS, ARCHIVE_PAGE_MAX_ENTRIES, ARCHIVE_PAGE_MAX_IMAGE_BYTES, ARCHIVE_TEXT_MAX_BYTES,
  validArchiveCursor, validArchiveId, type ArchiveCursor, type ArchiveDays, type ArchiveEntry, type ArchivePage, type ArchiveSearch,
} from '../../../packages/contracts/archive.ts';
import { historyDate } from '../../../packages/contracts/chat.ts';
import { validDate } from '../../../packages/contracts/anniversary.ts';

const dayMs = 24 * 60 * ARCHIVE_MINUTE_MS;
const beijingOffsetMs = 8 * 60 * ARCHIVE_MINUTE_MS;
const beijingDay = `floor((at + ${beijingOffsetMs}) / ${dayMs}.0)::integer`;

// History imported locally belongs to the room. Neither table depends on the
// live message sequence, attachments, member devices, or account sessions.
export const archiveSchema = `
  CREATE TABLE IF NOT EXISTS archive_batches (
    id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
    hidden boolean NOT NULL DEFAULT false
  );
  CREATE TABLE IF NOT EXISTS archive_entries (
    id text COLLATE "C" PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
    batch_id text NOT NULL REFERENCES archive_batches(id),
    speaker_id text NOT NULL CHECK (speaker_id IN ('a', 'b', 'system')),
    at bigint NOT NULL CHECK (at BETWEEN -${ARCHIVE_DATE_LIMIT} AND ${ARCHIVE_DATE_LIMIT} AND at % ${ARCHIVE_MINUTE_MS} = 0),
    ordinal bigint NOT NULL CHECK (ordinal BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}),
    body text CHECK (octet_length(body) BETWEEN 1 AND ${ARCHIVE_TEXT_MAX_BYTES}),
    image text,
    show_time boolean NOT NULL,
    image_bytes integer NOT NULL CHECK (image_bytes BETWEEN 0 AND ${ARCHIVE_IMAGE_MAX_BYTES}),
    CHECK ((body IS NOT NULL) <> (image IS NOT NULL)),
    CHECK (image_bytes = CASE WHEN image IS NULL THEN 0 ELSE
      octet_length(image) / 4 * 3 -
        CASE WHEN right(image, 2) = '==' THEN 2 WHEN right(image, 1) = '=' THEN 1 ELSE 0 END
      END),
    CHECK (image IS NULL OR image_bytes > 0)
  );
  CREATE INDEX IF NOT EXISTS archive_feed ON archive_entries(at DESC, ordinal DESC, id DESC);
  CREATE INDEX IF NOT EXISTS archive_by_batch ON archive_entries(batch_id);
  CREATE INDEX IF NOT EXISTS archive_by_beijing_day ON archive_entries((${beijingDay}) DESC) INCLUDE (batch_id);`;

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maxEncodedImage = Math.ceil(ARCHIVE_IMAGE_MAX_BYTES / 3) * 4;
const pageDataBudget = 2 * 1024 * 1024;

type ImportRow = ArchiveEntry & { imageBytes: number };
const incoming = `jsonb_to_recordset($1::jsonb) AS i(
  id text, "speakerId" text, at bigint, ordinal bigint, text text, image text, "showTime" boolean, "imageBytes" integer)`;

// floor keeps the day and time consistent for timestamps before the Unix epoch.
const beijingMinuteOfDay = `(e.at + ${beijingOffsetMs} - (${beijingDay})::bigint * ${dayMs})`;
const dateNumber = (date: string) => Date.parse(date + 'T00:00:00Z') / dayMs;
const dayWithinHistory = [dateNumber('1900-01-01'), dateNumber('2199-12-31')];
const midnight = (stamp: string) => `(extract(epoch FROM (${stamp} AT TIME ZONE INTERVAL '+08:00')) * 1000)::bigint`;

function timeOffset(time: string) {
  const [hours, minutes] = time.split(':').map(Number);
  return (hours * 60 + minutes) * ARCHIVE_MINUTE_MS;
}

function archiveSelection(before: ArchiveCursor | undefined, search: ArchiveSearch) {
  const where = ['NOT b.hidden'];
  const values: (string | number)[] = [];
  const bind = (value: string | number) => '$' + values.push(value);
  const { q, date, fromTime, toTime, speakerId, bodyType, filter } = search;
  if (before) where.push(`(e.at,e.ordinal,e.id) < (${bind(before.at)}::bigint,${bind(before.ordinal)}::bigint,${bind(before.id)})`);
  if (q) where.push(`strpos(lower(e.body), lower(${bind(q)})) > 0`);
  if (speakerId) where.push(`e.speaker_id = ${bind(speakerId)}`);
  if (bodyType === 'text') where.push('e.image_bytes = 0');
  if (bodyType === 'image' || filter === 'images') where.push('e.image_bytes > 0');
  const calendar = date && historyDate(date);
  if (calendar) {
    const start = bind(calendar.start) + '::timestamp';
    const end = `(${start} + interval '${calendar.period}')`;
    where.push(`e.at >= ${midnight(start)} AND e.at < ${midnight(end)}`);
  }
  if (fromTime) where.push(`${beijingMinuteOfDay} >= ${bind(timeOffset(fromTime))}::bigint`);
  if (toTime) where.push(`${beijingMinuteOfDay} <= ${bind(timeOffset(toTime))}::bigint`);
  return { where: where.join(' AND '), values };
}

function sameEntry(a: ArchiveEntry, b: ArchiveEntry) {
  return a.speakerId === b.speakerId && a.at === b.at && a.ordinal === b.ordinal &&
    a.text === b.text && a.image === b.image && a.showTime === b.showTime;
}

async function pngBytes(image: string): Promise<number> {
  if (!image.length || image.length > maxEncodedImage) throw new Error('invalid_archive_entry');
  const raw = Buffer.from(image, 'base64');
  if (raw.length > ARCHIVE_IMAGE_MAX_BYTES || raw.toString('base64') !== image ||
      !raw.subarray(0, pngSignature.length).equals(pngSignature)) throw new Error('invalid_archive_entry');
  try {
    const decoder = sharp(raw, { failOn: 'warning', limitInputPixels: 40_000_000 });
    const info = await decoder.metadata();
    if (info.format === 'png' && info.width && info.height) {
      await decoder.resize(1, 1, { fit: 'fill' }).raw().toBuffer();
      return raw.length;
    }
  } catch { /* Reject a PNG that cannot be decoded. */ }
  throw new Error('invalid_archive_entry');
}

async function importRows(entries: ArchiveEntry[]): Promise<ImportRow[]> {
  if (!Array.isArray(entries) || !entries.length || entries.length > ARCHIVE_IMPORT_MAX_ENTRIES) {
    throw new Error('archive_batch_limit');
  }
  const unique = new Map<string, ImportRow>();
  let bytes = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !validArchiveCursor(entry) ||
        (entry.speakerId !== 'a' && entry.speakerId !== 'b' && entry.speakerId !== 'system') ||
        typeof entry.showTime !== 'boolean') {
      throw new Error('invalid_archive_entry');
    }
    const { id, at, ordinal, speakerId, text, image, showTime } = entry;
    let imageBytes = 0;
    if (image === null && typeof text === 'string' && text.trim() && text.isWellFormed() && !text.includes('\0')) {
      const textBytes = Buffer.byteLength(text);
      if (textBytes > ARCHIVE_TEXT_MAX_BYTES) throw new Error('invalid_archive_entry');
      bytes += textBytes;
    } else if (text === null && typeof image === 'string') {
      bytes += image.length;
      if (bytes > ARCHIVE_IMPORT_MAX_BYTES) throw new Error('archive_batch_limit');
      imageBytes = await pngBytes(image);
    } else {
      throw new Error('invalid_archive_entry');
    }
    if (bytes > ARCHIVE_IMPORT_MAX_BYTES) throw new Error('archive_batch_limit');
    const previous = unique.get(id);
    if (previous && !sameEntry(previous, entry)) throw new Error('archive_conflict');
    unique.set(id, { id, at, ordinal, speakerId, text, image, showTime, imageBytes });
  }
  return [...unique.values()];
}

export function createArchive(db: PGlite) {
  return {
    async importArchive(batch: string, entries: ArchiveEntry[]): Promise<{ inserted: number; existing: number }> {
      if (!validArchiveId(batch)) throw new Error('invalid_archive_batch');
      const payload = JSON.stringify(await importRows(entries));
      return db.transaction(async tx => {
        await tx.query('INSERT INTO archive_batches (id) VALUES ($1) ON CONFLICT DO NOTHING', [batch]);
        const { rows: [state] } = await tx.query<{ hidden: boolean }>(
          'SELECT hidden FROM archive_batches WHERE id=$1 FOR UPDATE', [batch]);
        if (state.hidden) throw new Error('archive_batch_hidden');
        const { rows: added } = await tx.query(`
          INSERT INTO archive_entries (id,batch_id,speaker_id,at,ordinal,body,image,show_time,image_bytes)
          SELECT i.id,$2,i."speakerId",i.at,i.ordinal,i.text,i.image,i."showTime",i."imageBytes"
          FROM ${incoming} ORDER BY i.id COLLATE "C" ON CONFLICT (id) DO NOTHING RETURNING id`, [payload, batch]);
        const { rows: [check] } = await tx.query<{ conflict: boolean }>(`SELECT EXISTS (
          SELECT 1 FROM ${incoming} JOIN archive_entries e ON e.id=i.id
          WHERE (e.speaker_id,e.at,e.ordinal,e.body,e.image,e.show_time)
            IS DISTINCT FROM (i."speakerId",i.at,i.ordinal,i.text,i.image,i."showTime")
        ) AS conflict`, [payload]);
        if (check.conflict) throw new Error('archive_conflict');
        return { inserted: added.length, existing: entries.length - added.length };
      });
    },
    async hideArchiveBatch(batch: string): Promise<'hidden' | 'already_hidden' | 'not_found'> {
      if (!validArchiveId(batch)) throw new Error('invalid_archive_batch');
      const { rows: [result] } = await db.query<{ hidden: boolean; exists: boolean }>(`
        WITH changed AS (UPDATE archive_batches SET hidden=true WHERE id=$1 AND NOT hidden RETURNING id)
        SELECT EXISTS(SELECT 1 FROM changed) AS hidden, EXISTS(SELECT 1 FROM archive_batches WHERE id=$1) AS "exists"
      `, [batch]);
      return result.hidden ? 'hidden' : result.exists ? 'already_hidden' : 'not_found';
    },
    async archiveBatchStatus(batch: string): Promise<{ total: number; visible: number }> {
      if (!validArchiveId(batch)) throw new Error('invalid_archive_batch');
      const { rows: [status] } = await db.query<{ total: number; visible: number }>(`
        SELECT count(*)::int AS total, (count(*) FILTER (WHERE NOT b.hidden))::int AS visible
        FROM archive_entries e JOIN archive_batches b ON b.id=e.batch_id WHERE e.batch_id=$1`, [batch]);
      return status;
    },
    async archiveRevision() {
      // Appending entries or hiding a batch always increases at least one counter.
      const { rows: [r] } = await db.query<{ revision: string }>(`
        SELECT (SELECT count(*) FROM archive_entries)::text || ':' ||
               (SELECT count(*) FROM archive_batches WHERE hidden)::text AS revision`);
      return r.revision;
    },
    async archiveDays(before?: string): Promise<ArchiveDays> {
      if (before !== undefined && !validDate(before)) throw new Error('invalid_cursor');
      const [minDay, maxDay] = dayWithinHistory;
      const latest = before ? dateNumber(before) - 1 : maxDay;
      const { rows } = await db.query<{ day: number; count: number }>(`
        SELECT ${beijingDay} AS day, count(*)::int AS count
        FROM archive_entries e JOIN archive_batches b ON b.id=e.batch_id
        WHERE NOT b.hidden AND ${beijingDay} BETWEEN $1::integer AND $2::integer
        GROUP BY day ORDER BY day DESC LIMIT ${ARCHIVE_DAY_PAGE_LIMIT}
      `, [minDay, latest]);
      return { days: rows.map(({day, count}) => ({ date: new Date(day * dayMs).toISOString().slice(0, 10), count })) };
    },
    async archivePage(before?: ArchiveCursor, search: ArchiveSearch = {}): Promise<ArchivePage> {
      if (before !== undefined && !validArchiveCursor(before)) throw new Error('invalid_cursor');
      if (search.bodyType === 'audio' || search.bodyType === 'call' || search.filter === 'favorites') {
        return { entries: [], more: false };
      }
      const { where, values } = archiveSelection(before, search);
      return db.transaction(async tx => {
        // The first query returns only small metadata. Fetch image bodies only
        // for the prefix that fits both the page count and the byte budgets.
        const { rows: candidates } = await tx.query<{id: string; imageBytes: number; payloadBytes: number}>(`
          SELECT e.id,e.image_bytes AS "imageBytes",coalesce(octet_length(e.body),octet_length(e.image)) AS "payloadBytes"
          FROM archive_entries e JOIN archive_batches b ON b.id=e.batch_id
          WHERE ${where}
          ORDER BY e.at DESC,e.ordinal DESC,e.id DESC LIMIT ${ARCHIVE_PAGE_MAX_ENTRIES + 1}
        `, values);
        const ids: string[] = [];
        let imageBytes = 0;
        let payloadBytes = 0;
        for (const row of candidates) {
          imageBytes += row.imageBytes;
          payloadBytes += row.payloadBytes;
          if (ids.length >= ARCHIVE_PAGE_MAX_ENTRIES || imageBytes > ARCHIVE_PAGE_MAX_IMAGE_BYTES ||
              payloadBytes > pageDataBudget) break;
          ids.push(row.id);
        }
        if (!ids.length) return { entries: [], more: false };
        const { rows: entries } = await tx.query<ArchiveEntry>(`
          SELECT id,speaker_id AS "speakerId",at::double precision,ordinal::double precision,body AS text,image,show_time AS "showTime"
          FROM archive_entries WHERE id=ANY($1::text[]) ORDER BY at DESC,ordinal DESC,id DESC
        `, [ids]);
        return { entries, more: ids.length < candidates.length };
      });
    },
  };
}
