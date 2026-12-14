import { PGlite } from '@electric-sql/pglite';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { ALBUM_NOTE_LIMIT } from '../../packages/contracts/album.ts';
import { validDate } from '../../packages/contracts/anniversary.ts';
import { validMomentVersion } from '../../packages/contracts/moments.ts';
import { PERSPECTIVE_TEXT_LIMIT } from '../../packages/contracts/perspectives.ts';
import { WISH_LIMIT, wishDraft } from '../../packages/contracts/wishes.ts';
import { validMailbox,validMailReminder } from '../../apps/server/persistence/mail.ts';
import { todayWindow, validTodayRecord } from '../../packages/contracts/today.ts';
import { validPhotoSets,type PhotoSets } from '../../packages/contracts/photoSets.ts';
import { activeSetPhotos } from '../../apps/server/persistence/photoSets.ts';
import { validWallpaperRecord } from '../../packages/contracts/wallpaper.ts';
import { validTreasureMarks } from '../../apps/server/persistence/treasures.ts';
import { schema } from '../../apps/server/store.ts';
import { requireClipReader } from '../../apps/server/video/floor.ts';
import { ClipInventory, clipFeature } from '../../apps/server/clipArchive.ts';
import { tables,validKey } from '../../apps/server/snapshot.ts';

class IncompletePerspectives extends Error {
  constructor() { super('快照中的回忆视角不完整，请用新版程序重新导出。'); }
}

class IncompleteWishes extends Error {
  constructor() { super('快照中的共同心愿不完整，请用新版程序重新导出。'); }
}

function validWishRow(row: unknown) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const keys = ['id', 'kind', 'title', 'note', 'completed_on', 'memory_id', 'recording_id', 'revision', 'removed', 'created_at'];
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) return false;
  const { id, kind, title, note, completed_on, memory_id, recording_id, revision, removed, created_at } = row as Record<string, unknown>;
  if (!validMomentVersion(id, revision) || typeof revision !== 'number' || typeof removed !== 'boolean' ||
      typeof created_at !== 'string' || !Number.isFinite(Date.parse(created_at))) return false;
  if (removed) return revision >= 2 && kind === null && title === '' && note === '' && completed_on === null && memory_id === null && recording_id === null;
  const draft = wishDraft(kind, title, note);
  if (!draft || title !== draft.title || note !== draft.note || (completed_on !== null && (!validDate(completed_on) || revision < 2))) return false;
  return memory_id === null ? recording_id === null : completed_on !== null && revision >= 3 &&
    validMomentVersion(memory_id, 1) && validMomentVersion(recording_id, 1);
}

function validPerspectiveRow(row: unknown) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const keys = ['moment_id', 'protected_kind', 'a_body', 'b_body', 'a_revision', 'b_revision', 'revealed'];
  if (Object.keys(row).length !== keys.length || keys.some(key => !Object.hasOwn(row, key))) return false;
  const {moment_id, protected_kind, a_body, b_body, a_revision, b_revision, revealed} = row as Record<string, unknown>;
  const side = (body: unknown, revision: unknown) => typeof revision === 'number' && Number.isSafeInteger(revision) &&
    revision >= 0 && revision <= 2147483647 && revision % 2 === (body === null ? 0 : 1) &&
    (revealed === false || revision > 0) && (body === null || (typeof body === 'string' && body === body.trim() &&
      body.length > 0 && body.length <= PERSPECTIVE_TEXT_LIMIT && body.isWellFormed() && !body.includes('\0')));
  return validMomentVersion(moment_id, 1) && typeof revealed === 'boolean' &&
    (a_revision !== 0 || b_revision !== 0) && side(a_body,a_revision) && side(b_body,b_revision) &&
    (revealed || a_body === null || b_body === null) && protected_kind === (a_body !== null || b_body !== null ? 'memory' : null);
}

// Source is a successfully authenticated, unpacked archive. Destination must be new.
export async function restore(source:string,dest:string, now:() => number = Date.now){
  await mkdir(dest,{mode:0o700});
  await mkdir(join(dest,'media'),{mode:0o700});
  const db=new PGlite(join(dest,'db'));
  try{
    await db.exec(schema);
    await db.transaction(async tx=>{
      await tx.exec('DELETE FROM room_sequence; DELETE FROM anniversary');
      const input=createInterface({input:createReadStream(join(source,'room.jsonl')),crlfDelay:Infinity});
      // Imported rows already belong to the exported order version.
      await tx.exec('ALTER TABLE album_photos DISABLE TRIGGER album_membership');
      const clips=new ClipInventory();
      let clipRequired=false;
      const copy=async(key:string,bytes:number)=>{
        const path=join(source,'media',key);
        const file=await lstat(path);
        if(!file.isFile()||file.size!==bytes) throw new Error();
        await copyFile(path,join(dest,'media',key),constants.COPYFILE_EXCL);
      };
      const mailIds=new Set<string>();
      let mailRequired=false, hasMail=false, legacyMail=false;
      let setsRequired=false,photoSets:PhotoSets|undefined;
      let ideasRequired=false, hasIdeas=false, legacyIdeas=false;
      let treasuresRequired=false, hasTreasures=false, legacyTreasures=false;
      let notesRequired=false, hasNotes=false, legacyNotes=false;
      let end=false, pauseRequired=false, orderRequired=false, legacyOrder=false;
      let perspectivesRequired=false, exportedPerspectiveCount: number | undefined;
      let wishesRequired=false, exportedWishCount: number | undefined;
      let todayRequired=false, hasToday=false;
      let wallpaperRequired=false, hasWallpaper=false;
      const wallpaperPhotos=new Set<string>();
      const today = todayWindow(now()).day;
      for await (const line of input) {
        if(end)throw new Error();
        const item=JSON.parse(line);
        if(Object.hasOwn(item,'requires')){
          if(Object.keys(item).length!==1) throw new Error();
          if(item.requires===clipFeature && !clipRequired) clipRequired=true;
          else if(item.requires==='lamp-pause-v1'&&!pauseRequired) pauseRequired=true;
          else if(item.requires==='mailbox-v1'&&!mailRequired) mailRequired=true;
          else if(item.requires==='photo-sets-v1'&&!setsRequired) setsRequired=true;
          else if(item.requires==='private-ideas-v1'&&!ideasRequired) ideasRequired=true;
          else if(item.requires==='treasures-v1'&&!treasuresRequired) treasuresRequired=true;
          else if(item.requires==='album-notes-v1'&&!notesRequired) notesRequired=true;
          else if(item.requires==='album-order-v1'&&!orderRequired) orderRequired=true;
          else if(item.requires==='memory-perspectives-v1'&&!perspectivesRequired) perspectivesRequired=true;
          else if(item.requires==='shared-wishes-v1'&&!wishesRequired) wishesRequired=true;
          else if(item.requires==='today-card-v1'&&!todayRequired) todayRequired=true;
          else if(item.requires==='wallpaper-v1'&&!wallpaperRequired) wallpaperRequired=true;
          else throw new Error();
          continue;
        }
        if(item.end===1){
          if(clipRequired!==(clips.count>0) || Object.keys(item).length!==(clipRequired?3:1) ||
            (clipRequired && (item.videoClips!==clips.videoCount || item.videoTags!==clips.count))) throw new Error();
          end=true;
          continue;
        }
        const table=tables.find(t=>t===item.table);
        if(!table || !Array.isArray(item.rows))throw new Error();
        if(table==='participants') for(const row of item.rows){
          if(('mailbox' in row)!==('mail_reminder' in row)) throw new Error();
          if(!('mailbox' in row)) legacyMail=true;
          if(row.mailbox!=null&&!validMailbox(row.mailbox,mailIds)) throw new Error();
          if(row.mail_reminder!=null&&!validMailReminder(row.mail_reminder)) throw new Error();
          if(row.mailbox!=null||row.mail_reminder!=null) hasMail=true;
        }
        if(table==='memory_perspectives' && !item.rows.every(validPerspectiveRow)) throw new IncompletePerspectives();
        if(table==='shared_wishes' && !item.rows.every(validWishRow)) throw new IncompleteWishes();
        if(table==='room_sequence') for(const row of item.rows){
          if(row.wallpapers!==null && Object.hasOwn(row,'wallpapers')){
            const settings:unknown=row.wallpapers;
            if(!validWallpaperRecord(settings)) throw new Error();
            hasWallpaper=true;
            for(const slot of Object.values(settings)) if(slot.value?.kind==='photo') wallpaperPhotos.add(slot.value.id);
          }
          if(row.today_card!==null && Object.hasOwn(row,'today_card')){
            if(!validTodayRecord(row.today_card)) throw new Error();
            hasToday=true;
            if(row.today_card.day!==today) row.today_card=null;
          }
          if(row.photo_sets!=null){
            if(!validPhotoSets(row.photo_sets)||row.photo_sets.revision===0)throw new Error();
            photoSets=row.photo_sets;
          }
          if(Object.hasOwn(row,'memory_perspective_count')){
            if(!Number.isSafeInteger(row.memory_perspective_count) || row.memory_perspective_count<0) throw new IncompletePerspectives();
            exportedPerspectiveCount=row.memory_perspective_count;
          }
          // Recount from restored rows. Their inserts maintain the live total.
          row.memory_perspective_count=0;
          if(Object.hasOwn(row,'shared_wish_count')){
            if(!Number.isSafeInteger(row.shared_wish_count) || row.shared_wish_count<0) throw new IncompleteWishes();
            exportedWishCount=row.shared_wish_count;
          }
          row.shared_wish_count=0;
          if(!('album_order_version' in row)){
            legacyOrder=true;
            row.album_order_version=crypto.randomUUID();
          }
          if(!('lamp_paused' in row) && !('pause_revision' in row)){
            row.lamp_paused=false;
            row.pause_revision=0;
          }
          if(typeof row.lamp_paused!=='boolean'||!Number.isSafeInteger(row.pause_revision)||row.pause_revision<0)
            throw new Error();
        }
        if(table==='messages') for(const row of item.rows){
          const files=clips.files(row);
          if(clips.count && !clipRequired) throw new Error();
          for(const {key,bytes} of files) await copy(key,bytes);
          if (('idea_revision_a' in row)!==('idea_revision_b' in row)) throw new Error();
          if (!('idea_revision_a' in row)) legacyIdeas=true;
          for(const revision of [row.idea_revision_a,row.idea_revision_b]){
            if (revision==null) continue;
            if (row.recalled || !Number.isInteger(revision) || revision<1 || revision>2147483647) throw new Error();
            hasIdeas=true;
          }
          if (!('treasures' in row)) legacyTreasures=true;
          if (row.treasures==null) continue;
          if (row.recalled || !validTreasureMarks(row.treasures)) throw new Error();
          hasTreasures=true;
        }
        if(table==='album_photos') for(const row of item.rows){
          if(!('shared_position' in row)) legacyOrder=true;
          for(const owner of ['a','b']){
            const text=row['note_'+owner], revision=row['note_revision_'+owner];
            if(text===undefined || revision===undefined) legacyNotes=true;
            if(text==null && revision==null) continue;
            if(row.removed_at!=null || !Number.isInteger(revision) || revision<1 ||
              (text!==null && (typeof text!=='string' || !text.trim() || text.length>ALBUM_NOTE_LIMIT))) throw new Error();
            hasNotes=true;
          }
        }
        if(table==='attachments'||table==='album_photos') for(const {storage_key:key,bytes} of item.rows){
          if(table==='album_photos' && key===null)continue;
          if(!validKey.test(key)) throw new Error();
          await copy(key,bytes);
        }
        await tx.query('INSERT INTO '+table+' SELECT * FROM json_populate_recordset(NULL::'+table+',$1::json)',[JSON.stringify(item.rows)]);
      }
      await tx.exec('ALTER TABLE album_photos ENABLE TRIGGER album_membership');
      // json_populate_recordset ignores unknown columns. Check the destination
      // explicitly so a reader without the business migration cannot report success.
      if(clips.count)await requireClipReader(dest);
      if(clips.count && !(await tx.query(`SELECT 1 FROM messages HAVING
        count(clip_id)=$1 AND count(clip_data)=$1 AND count(clip_tag)=$2`,[clips.videoCount,clips.count])).rows.length) throw new Error();
      if((mailRequired&&!hasMail)||(legacyMail&&hasMail)) throw new Error();
      if(setsRequired&&!photoSets)throw new Error();
      if(photoSets&&!await activeSetPhotos(tx,photoSets.items.flatMap(item=>item.photoIds)))throw new Error();
      if ((ideasRequired&&!hasIdeas) || (legacyIdeas&&hasIdeas)) throw new Error();
      if(treasuresRequired && (legacyTreasures || !hasTreasures)) throw new Error();
      if(notesRequired && (legacyNotes || !hasNotes)) throw new Error();
      if(todayRequired && !hasToday) throw new Error();
      if(wallpaperRequired && !hasWallpaper) throw new Error();
      if(wallpaperPhotos.size && (await tx.query(`SELECT id FROM album_photos
        WHERE id=ANY($1::uuid[]) AND removed_at IS NULL AND storage_key IS NOT NULL`, [[...wallpaperPhotos]])).rows.length!==wallpaperPhotos.size)
        throw new Error();
      if(orderRequired && (legacyOrder || !(await tx.query(
        'SELECT 1 FROM album_photos WHERE removed_at IS NULL AND shared_position IS NOT NULL LIMIT 1')).rows.length)) throw new Error();
      if((await tx.query(`SELECT 1 FROM album_photos WHERE shared_position IS NOT NULL
        GROUP BY shared_position HAVING count(*)>1 OR bool_or(removed_at IS NOT NULL) LIMIT 1`)).rows.length) throw new Error();
      if(pauseRequired && !(await tx.query('SELECT 1 FROM room_sequence WHERE lamp_paused')).rows.length) throw new Error();
      const {rows:[{count}]}=await tx.query<{count:number}>('SELECT count(*)::int AS count FROM memory_perspectives');
      if(perspectivesRequired !== (count > 0) || (perspectivesRequired && exportedPerspectiveCount === undefined) ||
          (exportedPerspectiveCount !== undefined && exportedPerspectiveCount !== count))
        throw new IncompletePerspectives();
      const {rows:[wishes]}=await tx.query<{total:number;active:number}>(`SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE NOT removed))::int AS active FROM shared_wishes`);
      if(wishes.active > WISH_LIMIT || wishesRequired !== (wishes.total > 0) ||
          (wishesRequired && exportedWishCount === undefined) || (exportedWishCount !== undefined && exportedWishCount !== wishes.total))
        throw new IncompleteWishes();
      if(!end || !(await tx.query(`SELECT 1 FROM room_sequence WHERE room=1 AND seq=(SELECT count(*) FROM messages)
        AND seq=coalesce((SELECT max(seq) FROM messages),0) AND (SELECT count(*) FROM participants)=2
        AND NOT EXISTS(SELECT 1 FROM attachments a LEFT JOIN messages m ON a.id=m.attachment_id
          WHERE m.seq IS DISTINCT FROM a.message_seq)
        AND NOT EXISTS(SELECT 1 FROM moment_album_photos p JOIN moments m ON m.id=p.moment_id
          JOIN album_photos a ON a.id=p.photo_id WHERE m.kind <> 'memory' OR a.storage_key IS NULL)`)).rows.length)throw new Error();
    });
  } finally {await db.close();}
}
if(import.meta.main) {
  try {await restore(process.argv[2],process.argv[3]);console.log('副本恢复与核对成功，未切换服务');}
  catch(error) {console.error(error instanceof IncompletePerspectives || error instanceof IncompleteWishes ? error.message : '恢复中止，请保留原数据并核对归档和空目录');process.exitCode=1;}
}
