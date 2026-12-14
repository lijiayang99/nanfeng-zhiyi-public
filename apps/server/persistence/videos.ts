import {validClip} from '../video/format.ts';
export {validClip};
import {createHash} from 'node:crypto';
import type {PGlite,Transaction} from '@electric-sql/pglite';
import {CLIENT_ID} from '../../../packages/contracts/chat.ts';
import {lockSession} from './accounts.ts';
import {lockRoom,nextSeq} from './room.ts';
import type {PlaybackGrant} from '../video/playback.ts';

export type ClipData=PlaybackGrant & {width:number;height:number;durationMs:number;hasAudio:boolean};
export type Ticket={id:string;requestId:string};
type State='waiting'|'cancelled'|'inserted'|'existing'|'recalled'|'conflict'|'unauthorized'|'missing'|'expired'|'invalid'|'capacity';
type Outcome={state:State;seq?:number};
const valid=(id:string)=>typeof id==='string'&&CLIENT_ID.test(id)&&id===id.toLowerCase();
export function clipData(raw:string|null):ClipData|undefined{
  if(!raw||raw.length>512)return;
  try {const data=JSON.parse(raw);if(validClip(data))return data;}catch{}
}
export const videoSchema=`
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS clip_id uuid;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS clip_data text;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS clip_tag text;
  CREATE UNIQUE INDEX IF NOT EXISTS used_clip ON messages(clip_tag) WHERE clip_tag IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS clip_video_key ON messages((clip_data::jsonb#>>'{video,key}')) WHERE clip_data IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS clip_cover_key ON messages((clip_data::jsonb#>>'{cover,key}')) WHERE clip_data IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS unique_clip ON messages(clip_id) WHERE clip_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS video_tickets (
    upload uuid PRIMARY KEY, member text NOT NULL REFERENCES participants(id), request uuid NOT NULL,
    digest text NOT NULL,
    deadline timestamptz NOT NULL, cancelled boolean NOT NULL, UNIQUE(member,request)
  );
  CREATE TABLE IF NOT EXISTS video_gc (video_key text PRIMARY KEY, cover_key text NOT NULL UNIQUE);
  CREATE OR REPLACE FUNCTION clear_recalled_video() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF OLD.clip_id IS NOT NULL THEN
      INSERT INTO video_gc(video_key,cover_key) VALUES
        (OLD.clip_data::jsonb#>>'{video,key}',OLD.clip_data::jsonb#>>'{cover,key}');
    END IF;
    NEW.clip_id:=NULL;
    NEW.clip_data:=NULL;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER clear_recalled_video BEFORE UPDATE OF recalled ON messages
    FOR EACH ROW WHEN (NEW.recalled) EXECUTE FUNCTION clear_recalled_video();`;

type Operation={kind:'begin';expiresAt:number}|{kind:'cancel'}|{kind:'query'}|
  {kind:'publish';data:ClipData;promote:()=>Promise<void>};

// Only a trusted supervisor can supply a ticket confirmed against the upload's
// actor and immutable request ID. Never accept storage keys or expiry from HTTP.
// Losing SQLite staging cannot reverse a PGlite decision. Re-read on lost ACK.
export function createVideos(db:PGlite,now:()=>number){
  async function decide(tx:Transaction,digest:string,t:Ticket,op:Operation):Promise<Outcome>{
    if(!valid(t.id)||!valid(t.requestId))return {state:'invalid'};
    const member=await lockSession(tx,digest);
    if(!member)return {state:'unauthorized'};
    await lockRoom(tx);
    const at=now();
    const {rows:[msg]}=await tx.query<{seq:number;recalled:boolean;clip_id:string|null}>(
      'SELECT seq,recalled,clip_id FROM messages WHERE speaker_id=$1 AND client_message_id=$2',[member,t.requestId]);
    if(msg){
      if(msg.recalled)return {state:'recalled',seq:msg.seq};
      return msg.clip_id===t.id?{state:'existing',seq:msg.seq}:{state:'conflict'};
    }
    const tag=createHash('sha256').update(t.id).digest('hex');
    if((await tx.query('SELECT 1 FROM messages WHERE clip_tag=$1 OR clip_id=$2 LIMIT 1',[tag,t.id])).rows.length)
      return {state:'conflict'};
    await tx.query('DELETE FROM video_tickets WHERE deadline <= $1',[new Date(at)]);
    const {rows:[row]}=await tx.query<{upload:string;member:string;request:string;digest:string;cancelled:boolean;deadline:Date}>(
      'SELECT * FROM video_tickets WHERE upload=$1 OR (member=$2 AND request=$3) FOR UPDATE',[t.id,member,t.requestId]);
    if(!row){
      if(op.kind!=='begin'&&op.kind!=='cancel')return {state:'missing'};
      // Early cancel is a tombstone, including when the registration is delayed.
      const until=op.kind==='begin'?op.expiresAt:at+86400000;
      if(!Number.isSafeInteger(until)||until<=at||until>at+86400000)return {state:'expired'};
      if((await tx.query('SELECT 1 FROM video_tickets WHERE member=$1 OFFSET 127 LIMIT 1',[member])).rows.length)
        return {state:'capacity'};
      await tx.query('INSERT INTO video_tickets VALUES ($1,$2,$3,$4,$5,$6)',[t.id,member,t.requestId,digest,new Date(until),op.kind==='cancel']);
      return {state:op.kind==='cancel'?'cancelled':'waiting'};
    }
    if(row.digest!==digest||row.member!==member)return {state:'unauthorized'};
    if(row.upload!==t.id||row.request!==t.requestId)return {state:'conflict'};
    if(row.cancelled)return {state:'cancelled'};
    if(op.kind==='cancel'){
      await tx.query('UPDATE video_tickets SET cancelled=true,deadline=$1 WHERE upload=$2',[new Date(at+86400000),t.id]);
      return {state:'cancelled'};
    }
    if(op.kind==='begin'&&op.expiresAt>row.deadline.getTime()){
      // Only the staging supervisor can supply this rolling, hard-capped expiry.
      if(!Number.isSafeInteger(op.expiresAt)||op.expiresAt>at+86400000)return {state:'expired'};
      await tx.query('UPDATE video_tickets SET deadline=$1 WHERE upload=$2',[new Date(op.expiresAt),t.id]);
    }
    if(op.kind!=='publish')return {state:'waiting'};
    const data=op.data;
    const raw=JSON.stringify(data);
    if(!validClip(data)||!clipData(raw))return {state:'invalid'};
    if((await tx.query(`SELECT 1 FROM messages WHERE clip_data IS NOT NULL AND
          (clip_data::jsonb#>>'{video,key}'=$1 OR clip_data::jsonb#>>'{cover,key}'=$2)
        UNION ALL SELECT 1 FROM video_gc WHERE video_key=$1 OR cover_key=$2
        UNION ALL SELECT 1 FROM attachments WHERE storage_key IN ($1,$2)
        UNION ALL SELECT 1 FROM album_photos WHERE storage_key IN ($1,$2) LIMIT 1`,
        [data.video.key,data.cover.key])).rows.length)return {state:'conflict'};
    // Only local, constant-time links of two already synced, immutable files.
    // No decoding, IPC or arbitrary client input while holding the room lock.
    await op.promote();
    if(!await lockSession(tx,digest)||now()>=row.deadline.getTime())throw new Error('expired_video_delivery');
    const seq=await nextSeq(tx);
    await tx.query(`INSERT INTO messages(seq,speaker_id,client_message_id,origin,body_type,body,reply_policy,clip_id,clip_data,clip_tag)
      VALUES($1,$2,$3,'human','text','[视频]','human-only',$4,$5,$6)`,[seq,member,t.requestId,t.id,raw,tag]);
    await tx.query('DELETE FROM video_tickets WHERE upload=$1',[t.id]);
    return {state:'inserted',seq};
  }
  return {
    videoDecision:(digest:string,t:Ticket,op:Operation)=>db.transaction(tx=>decide(tx,digest,t,op)),
    async refreshVideo(digest:string,id:string,expiresAt:number){
      const at=now();
      if(!valid(id)||!Number.isSafeInteger(expiresAt)||expiresAt<=at||expiresAt>at+86400000)return false;
      const {rows}=await db.query(`UPDATE video_tickets t SET deadline=GREATEST(deadline,$3)
        WHERE upload=$1 AND digest=$2 AND deadline>$4 AND NOT cancelled
        AND EXISTS(SELECT 1 FROM sessions WHERE digest=$2 AND expires_at>clock_timestamp() AND user_id=t.member)
        RETURNING upload`,[id,digest,new Date(expiresAt),new Date(at)]);
      return rows.length===1;
    },
    async videoAccess(digest:string,id:string){
      if(!valid(id))return;
      const {rows:[msg]}=await db.query<{clip_data:string}>(`SELECT clip_data FROM messages WHERE clip_id=$1
        AND NOT recalled AND origin='human' AND body_type='text' AND body='[视频]' AND reply_policy='human-only'
        AND EXISTS (SELECT 1 FROM sessions WHERE digest=$2 AND expires_at>clock_timestamp())`,[id,digest]);
      return msg&&clipData(msg.clip_data);
    },
    async videoReceiptState(id:string){
      const {rows:[row]}=await db.query<{state:'sent'|'waiting'|'unused'}>(`SELECT CASE
        WHEN EXISTS(SELECT 1 FROM messages WHERE clip_id=$1 AND NOT recalled) THEN 'sent'
        WHEN EXISTS(SELECT 1 FROM video_tickets t JOIN sessions s ON s.digest=t.digest WHERE t.upload=$1
          AND s.expires_at>clock_timestamp() AND NOT t.cancelled AND t.deadline>$2) THEN 'waiting'
        ELSE 'unused' END AS state`,[id,new Date(now())]);
      return row.state;
    },
    async requiresClipReader(){
      return (await db.query('SELECT 1 FROM messages WHERE clip_tag IS NOT NULL LIMIT 1')).rows.length>0;
    },
    async videoGarbage(){
      return (await db.query<{video_key:string;cover_key:string}>(`SELECT * FROM video_gc g WHERE
        NOT EXISTS (SELECT 1 FROM messages WHERE clip_data IS NOT NULL AND
          (clip_data::jsonb#>>'{video,key}'=g.video_key OR clip_data::jsonb#>>'{cover,key}'=g.cover_key))
        AND NOT EXISTS (SELECT 1 FROM attachments WHERE storage_key=g.cover_key OR storage_key=g.video_key)
        AND NOT EXISTS (SELECT 1 FROM album_photos WHERE storage_key=g.cover_key OR storage_key=g.video_key)
        LIMIT 16`)).rows;
    },
    async hasVideoGarbage(){return (await db.query('SELECT 1 FROM video_gc LIMIT 1')).rows.length>0;},
    async collectedVideo(video:string,cover:string){
      await db.query('DELETE FROM video_gc WHERE video_key=$1 AND cover_key=$2',[video,cover]);
    }
  };
}
