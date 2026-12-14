import type { PGlite } from '@electric-sql/pglite';
import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { ClipInventory, videoKey, coverKey } from './clipArchive.ts';
import { validKey } from './snapshot.ts';

// Match the unbound upload expiry in apps/server/main.ts.
const pendingUploadAgeMs = 60 * 60 * 1000;

type LinkCounts = {
  message_reference_errors: number;
  attachment_reference_errors: number;
  expired_uploads: number;
};

type MediaRow = { storage_key: string; bytes: number };

export async function auditMedia(db: PGlite, directory: string, now = Date.now()) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('media directory required');
  const { counts, attachments, album, clips, gc } = await db.transaction(async tx => {
    await tx.exec('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const { rows: [counts] } = await tx.query<LinkCounts>(`
      SELECT
        (SELECT count(*)::int FROM messages m LEFT JOIN attachments a ON a.id = m.attachment_id
          WHERE (m.attachment_id IS NOT NULL OR m.body_type IN ('image', 'audio'))
            AND (a.id IS NULL OR a.message_seq IS DISTINCT FROM m.seq OR m.recalled
                 OR a.kind IS DISTINCT FROM m.body_type OR a.uploader_id IS DISTINCT FROM m.speaker_id)
        ) AS message_reference_errors,
        (SELECT count(*)::int FROM attachments a LEFT JOIN messages m ON m.seq = a.message_seq
          WHERE a.message_seq IS NOT NULL
            AND (m.attachment_id IS DISTINCT FROM a.id OR m.recalled
                 OR a.kind IS DISTINCT FROM m.body_type OR a.uploader_id IS DISTINCT FROM m.speaker_id)
        ) AS attachment_reference_errors,
        (SELECT count(*)::int FROM attachments WHERE message_seq IS NULL AND created_at < $1
        ) AS expired_uploads`, [new Date(now - pendingUploadAgeMs)]);
    const { rows: attachments } = await tx.query<MediaRow>('SELECT storage_key, bytes FROM attachments');
    const { rows: [catalog] } = await tx.query<{ table: string | null }>("SELECT to_regclass('public.album_photos')::text AS table");
    const album = catalog.table
      ? (await tx.query<MediaRow>('SELECT storage_key, bytes FROM album_photos WHERE storage_key IS NOT NULL')).rows
      : [];
    // Read legacy copies as-is. Never run schema migrations on an audit clone.
    const {rows:[catalogue]}=await tx.query<{columns:number;gc:boolean}>(`
      SELECT count(*)::int AS columns, to_regclass('public.video_gc') IS NOT NULL AS gc
      FROM pg_attribute WHERE attrelid='messages'::regclass AND NOT attisdropped
        AND attname IN ('clip_id','clip_data','clip_tag')`);
    if(catalogue.columns!==0 && catalogue.columns!==3) throw new Error('partial video migration');
    const clips=catalogue.columns ? (await tx.query<Record<string,unknown>>(`
      SELECT clip_id,clip_data,clip_tag,recalled,body_type,origin,body,attachment_id,reply_policy
      FROM messages WHERE clip_id IS NOT NULL OR clip_data IS NOT NULL OR clip_tag IS NOT NULL`)).rows : [];
    const gc=catalogue.gc ? (await tx.query<{video_key:string;cover_key:string}>(
      'SELECT video_key,cover_key FROM video_gc')).rows : [];
    return { counts, attachments, album, clips, gc };
  });

  const report = {
    attachment_rows: attachments.length, regular_media_files: 0,
    ...(gc.length ? {pending_video_files:0} : {}),
    ...counts, missing_files: 0, wrong_size_files: 0, invalid_storage_keys: 0,
    nonregular_references: 0, orphan_files: 0, unexpected_entries: 0,
  };
  const media = [...attachments, ...album];
  const registered = new Set(media.map(row => row.storage_key));
  const inventory=new ClipInventory();
  const liveVideo=new Set<string>();
  for(const row of clips) {
    try {
      const files=inventory.files(row);
      if(files.some(file=>registered.has(file.key))) throw new Error('duplicate reference');
      for(const {key,bytes} of files) {
        media.push({storage_key:key,bytes});
        liveVideo.add(key);
        registered.add(key);
      }
    } catch { report.message_reference_errors++; }
  }
  const pending=new Set<string>();
  for(const {video_key,cover_key} of gc) {
    for(const [key,pattern] of [[video_key,videoKey],[cover_key,coverKey]] as const){
      if(typeof key!=='string' || !pattern.test(key)) report.invalid_storage_keys++;
      else if(registered.has(key) || pending.has(key)) report.message_reference_errors++;
      else pending.add(key);
    }
  }
  for (const { storage_key: key, bytes } of media) {
    if (!liveVideo.has(key) && !validKey.test(key)) {
      report.invalid_storage_keys++;
      continue;
    }
    try {
      const file = await lstat(join(directory, key));
      if (!file.isFile()) report.nonregular_references++;
      else if (file.size !== bytes) report.wrong_size_files++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      report.missing_files++;
    }
  }
  for await (const entry of await opendir(directory)) {
    if (entry.isFile()) {
      report.regular_media_files++;
      if(pending.has(entry.name)) report.pending_video_files=(report.pending_video_files ?? 0)+1;
      else if (!registered.has(entry.name)) report.orphan_files++;
    }
    if (!entry.isFile() || (!validKey.test(entry.name) && !videoKey.test(entry.name))) report.unexpected_entries++;
  }
  return report;
}
