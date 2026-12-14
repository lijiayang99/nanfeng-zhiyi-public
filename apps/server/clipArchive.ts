import { createHash } from 'node:crypto';

// Only durable, sent short videos belong in a room snapshot. A text message
// may literally say "[视频]", so never infer a clip from its visible body.
export const clipFeature = 'video-clips-v1';
export const videoKey = /^[0-9a-f]{48}\.mp4$/;
export const coverKey = /^[0-9a-f]{48}\.jpg$/;
const uploadId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type Media = {key:string;bytes:number};
function invalid():never { throw new Error('invalid video snapshot'); }
function fields(value:unknown,keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));
}
function positive(n:unknown,max:number):n is number {
  return typeof n==='number' && Number.isSafeInteger(n) && n>0 && n<=max;
}
function media(value:unknown,key:RegExp,max:number):Media {
  if(!fields(value,['key','bytes']) || typeof value.key!=='string' || !key.test(value.key) ||
     !positive(value.bytes,max)) invalid();
  return {key:value.key,bytes:value.bytes};
}

export function archivedClip(row:Record<string,unknown>) {
  const {clip_id:id,clip_data:raw,clip_tag:tag}=row;
  const columns=['clip_id','clip_data','clip_tag'].filter(key=>Object.hasOwn(row,key)).length;
  if(!columns || (id===null && raw===null && tag===null)) return null;
  if(columns!==3 || typeof tag!=='string' || !/^[a-f0-9]{64}$/.test(tag) || row.origin!=='human' ||
    row.body_type!=='text' || row.attachment_id!==null || row.reply_policy!=='human-only') invalid();
  if(row.recalled===true && row.body==='消息已撤回' && id===null && raw===null) return null;
  if(typeof id!=='string'||!uploadId.test(id)||typeof raw!=='string'||raw.length>512||
    row.recalled!==false || row.body!=='[视频]' || createHash('sha256').update(id).digest('hex')!==tag) invalid();
  let info:unknown;
  try { info=JSON.parse(raw); } catch { invalid(); }
  if(!fields(info,['video','cover','width','height','durationMs','hasAudio']) ||
    !positive(info.width,1280) || !positive(info.height,1280) || info.width%2 || info.height%2 ||
    Math.min(info.width,info.height)>720 || !positive(info.durationMs,30000) ||
    typeof info.hasAudio!=='boolean' || JSON.stringify(info)!==raw) invalid();
  return {id,video:media(info.video,videoKey,12*1024*1024),cover:media(info.cover,coverKey,512*1024)};
}

export class ClipInventory {
  private readonly tags=new Set<string>();
  private live=0;
  private legacy=false;
  get count(){return this.tags.size;}
  get videoCount(){return this.live;}
  files(row:Record<string,unknown>):Media[] {
    const clip=archivedClip(row);
    if(!Object.hasOwn(row,'clip_id')) this.legacy=true;
    if(typeof row.clip_tag==='string') {
      if(this.tags.has(row.clip_tag)) invalid();
      this.tags.add(row.clip_tag);
    }
    if(clip) this.live++;
    if(this.legacy && this.count>0) invalid();
    return clip ? [clip.video,clip.cover] : [];
  }
}
