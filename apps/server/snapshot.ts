import { ClipInventory, clipFeature } from './clipArchive.ts';
import { createServer } from 'node:net';
import { open, mkdir, link, lstat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { todayWindow, validTodayRecord } from '../../packages/contracts/today.ts';
import { validWallpaperRecord } from '../../packages/contracts/wallpaper.ts';

// Dependency order matters on restore. Restored devices must log in again.
// Do not export live sessions, notification subscriptions or signing keys.
export const tables = ['participants','room_login','room_sequence','anniversary','duty_states',
  'moments','moment_creations','memory_perspectives','shared_wishes','attachments','messages','favorites','calls','archive_batches','album_photos','moment_album_photos','archive_entries'] as const;
export const validKey = /^[a-f0-9]{48}\.(jpg|png|webp|webm|m4a|ogg)$/;

const activeCall = "SELECT 1 FROM calls WHERE phase IN ('ringing','active') LIMIT 1";
const countHistory = 'SELECT count(*)::int AS total FROM archive_entries';

// Imports only append immutable rows. Batch visibility is already frozen in
// the room transaction. An append during paging invalidates this attempt.
async function appendHistory(db:PGlite, output:FileHandle, expected:number, start:number) {
  let last = '', written = 0;
  while (written < expected) {
    if (performance.now()-start > 8000) throw new Error('archive timeout');
    const {rows} = await db.query<{id:string; data:string}>(
      'SELECT id, row_to_json(r)::text AS data FROM archive_entries r WHERE id > $1 ORDER BY id LIMIT 8', [last]);
    if (!rows.length || written+rows.length > expected) throw new Error('archive changed');
    // row_to_json emits compact, escaped JSON for the scalar history columns.
    await output.writeFile('{"table":"archive_entries","rows":['+rows.map(row=>row.data).join(',')+']}\n');
    last = rows[rows.length-1].id;
    written += rows.length;
  }
  if ((await db.query<{total:number}>(countHistory)).rows[0].total !== expected) throw new Error('archive changed');
  if ((await db.query(activeCall)).rows.length) throw new Error('call active');
  if (performance.now()-start > 8000) throw new Error('archive timeout');
}

// PGlite serializes transactions. Only pin immutable media here, never copy,
// compress or encrypt file bodies while other requests are waiting for the DB.
export async function exportRoom(db:PGlite, media:string, target:string, now:() => number = Date.now) {
  const files=join(target,'media');
  await mkdir(files,{mode:0o700});
  const clips=new ClipInventory();
  const pin=async(key:string,bytes:number)=>{
    const path=join(files,key);
    await link(join(media,key),path);
    const file=await lstat(path);
    if(!file.isFile() || file.size!==bytes) throw new Error('incomplete media');
  };
  const output=await open(join(target,'room.jsonl'),'wx',0o600);
  try {
    const began = performance.now();
    const expected = await db.transaction(async tx=>{
      const start=performance.now();
      const today=todayWindow(now()).day;
      await tx.exec('SET TRANSACTION READ ONLY');
      if ((await tx.query(activeCall)).rows.length)
        throw new Error('call active');
      if (!(await tx.query(`SELECT 1 FROM room_sequence WHERE room=1 AND
        memory_perspective_count=(SELECT count(*) FROM memory_perspectives)`)).rows.length) throw new Error('perspective count mismatch');
      if (!(await tx.query(`SELECT 1 FROM room_sequence WHERE room=1 AND
        shared_wish_count=(SELECT count(*) FROM shared_wishes)`)).rows.length) throw new Error('wish count mismatch');
      let ideasDeclared=false;
      let notesDeclared=false, treasuresDeclared=false;
      for(const table of tables) {
        if (table==='archive_entries') continue;
        if (table==='album_photos' && (await tx.query(
          'SELECT 1 FROM album_photos WHERE removed_at IS NULL AND shared_position IS NOT NULL LIMIT 1')).rows.length)
          await output.writeFile('{"requires":"album-order-v1"}\n');
        const filter=table==='attachments' ? ' WHERE message_seq IS NOT NULL' : '';
        const order=table==='messages' ? ' ORDER BY seq' :
          table==='moment_creations' || table==='archive_batches' || table==='album_photos' ? ' ORDER BY id' :
          table==='moment_album_photos' ? ' ORDER BY moment_id,position' : '';
        // Keep tombstones even after the file is no longer reachable from either view.
        const data=table==='album_photos' ? `CASE WHEN removed_at IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM moment_album_photos WHERE photo_id=r.id
        ) THEN (to_jsonb(r) || '{"storage_key":null}'::jsonb)::text ELSE row_to_json(r)::text END` : 'row_to_json(r)::text';
        await tx.exec('DECLARE batch NO SCROLL CURSOR FOR SELECT '+data+' AS data FROM '+table+' r'+filter+order);
        for(;;){
          if (performance.now()-start>1800) throw new Error('snapshot busy');
          const {rows}=await tx.query<{data:string}>('FETCH 128 FROM batch');
          if (!rows.length) break;
          if(table==='attachments'||table==='album_photos') for(const row of rows){
            const {storage_key:key,bytes}=JSON.parse(row.data);
            if(table==='album_photos' && key===null)continue;
            if(!validKey.test(key)) throw new Error('invalid storage key');
            await pin(key,bytes);
          }
          const batch=rows.map(r=>JSON.parse(r.data));
          if(table==='messages'){
            const first=clips.count===0;
            for(const row of batch) for(const {key,bytes} of clips.files(row)) await pin(key,bytes);
            if(first && clips.count) await output.writeFile(JSON.stringify({requires:clipFeature})+'\n');
          }
          if(table==='participants' && batch.some(r=>r.mailbox!=null||r.mail_reminder!=null))
            await output.writeFile('{"requires":"mailbox-v1"}\n');
          if(table==='messages' && !ideasDeclared && batch.some(r=>r.idea_revision_a!=null || r.idea_revision_b!=null)){
            await output.writeFile('{"requires":"private-ideas-v1"}\n');
            ideasDeclared=true;
          }
          if(table==='messages' && !treasuresDeclared && batch.some(r=>r.treasures!=null)){
            await output.writeFile('{"requires":"treasures-v1"}\n');
            treasuresDeclared=true;
          }
          if(table==='room_sequence' && batch.some(r=>r.photo_sets!=null))
            await output.writeFile('{"requires":"photo-sets-v1"}\n');
          if(table==='room_sequence' && batch.some(r=>r.lamp_paused))
            await output.writeFile('{"requires":"lamp-pause-v1"}\n');
          if(table==='room_sequence' && batch.some(r=>r.memory_perspective_count>0))
            await output.writeFile('{"requires":"memory-perspectives-v1"}\n');
          if(table==='room_sequence' && batch.some(r=>r.shared_wish_count>0))
            await output.writeFile('{"requires":"shared-wishes-v1"}\n');
          if(table==='room_sequence') for(const row of batch) if(row.today_card!==null){
            if(!validTodayRecord(row.today_card)) throw new Error('Invalid shared today card');
            if(row.today_card.day===today) await output.writeFile('{"requires":"today-card-v1"}\n');
            else row.today_card=null;
          }
          if(table==='room_sequence') for(const row of batch) if(row.wallpapers!==null){
            if(!validWallpaperRecord(row.wallpapers)) throw new Error('Invalid wallpaper record');
            await output.writeFile('{"requires":"wallpaper-v1"}\n');
          }
          if(table==='album_photos' && !notesDeclared && batch.some(r=>
              r.note_revision_a!=null || r.note_revision_b!=null || r.note_a!=null || r.note_b!=null)){
            // Legacy json_populate_recordset silently ignores unknown fields.
            // Reject incompatible readers before they silently discard saved notes.
            await output.writeFile('{"requires":"album-notes-v1"}\n');
            notesDeclared=true;
          }
          await output.writeFile(JSON.stringify({table,rows:batch})+'\n');
        }
        await tx.exec('CLOSE batch');
      }
      return (await tx.query<{total:number}>(countHistory)).rows[0].total;
    });
    await appendHistory(db,output,expected,began);
    // Pre-clip incremental.py accepts only the exact {"end":1} terminator.
    // A nonempty tag count makes it refuse to publish an archive missing both files.
    await output.writeFile(JSON.stringify(clips.count ? {end:1,videoClips:clips.videoCount,videoTags:clips.count} : {end:1})+'\n');
  } finally { await output.close(); }
}

// No HTTP endpoint. Only the service account can reach this 0700 directory.
export function snapshotSocket(socketPath:string,root:string,run:(target:string)=>Promise<void>) {
  let busy=false;
  return createServer({allowHalfOpen:true},socket=>{
    let name='';
    socket.setTimeout(10000,()=>socket.destroy());
    socket.on('error',()=>socket.destroy());
    socket.on('data',chunk=>{name+=chunk.toString(); if(name.length>40)socket.destroy();});
    socket.on('end',async()=>{
      if(socket.destroyed || busy || !/^\.snapshot-[a-zA-Z0-9]{12}$/.test(name)) return socket.end('busy');
      busy=true;
      try {await run(join(root,name));socket.end('ok');}
      catch (error) {
        const reason = error instanceof Error ? error.message : '';
        const safe = ['call active','snapshot busy','archive timeout','archive changed',
          'invalid storage key','incomplete media'].includes(reason);
        console.warn('Snapshot unavailable',safe ? reason : 'other');
        socket.end('unavailable');
      }
      finally {busy=false;}
    });
  }).listen(socketPath);
}
