import {renameSync,mkdtempSync,writeFileSync,openSync,closeSync,fsyncSync,realpathSync,lstatSync} from 'node:fs';
import {createHash,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {CLIENT_ID} from '../../../packages/contracts/chat.ts';
import {validClip} from './format.ts';
import type {Ticket} from '../persistence/videos.ts';

const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const key=()=>randomBytes(24).toString('hex');
function flush(name:string) {
  const fd=openSync(name,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
export function privateDir(dir:string){
  const info=lstatSync(dir);
  if(!info.isDirectory()||info.uid!==process.getuid?.()||(info.mode&0o077)||realpathSync(dir)!==dir||dir==='/')
    throw Error('private_directory_required');
  return info.dev;
}
export function validId(id:string){
  return typeof id==='string'&&CLIENT_ID.test(id)&&id===id.toLowerCase();
}
// Called synchronously only in the conversion supervisor, never on HTTP requests.
// No credential, chat body, input media, or device name in the receipt.
export function ownerTag(digest:string){
  if(!/^[a-f0-9]{64}$/.test(digest))throw Error('invalid_session');
  return createHash('sha256').update('clip-receipt/v1/'+digest).digest('hex');
}
export function separate(root:string,state:string){
  if(privateDir(root)!==privateDir(state)||root===state||state.startsWith(root+'/')||root.startsWith(state+'/'))
    throw Error('invalid_roots');
}
export function acceptClip(root:string,state:string,digest:string,t:Ticket,out:{
  video:Buffer;cover:Buffer;width:number;height:number;durationMs:number;hasAudio:boolean;
}):true{
  separate(root,state);
  const owner=ownerTag(digest);
  if(!validId(t.id)||!validId(t.requestId))throw Error('invalid_ticket');

  const {width,height,durationMs,hasAudio,video,cover}=out;
  const data={width,height,durationMs,hasAudio,video:{key:key()+'.mp4',bytes:video.length},
    cover:{key:key()+'.jpg',bytes:cover.length}};
  if(!validClip(data))throw Error('invalid_clip');
  const folder=mkdtempSync(join(root,'.making-'));
  const options={mode:0o600,flag:'wx',flush:true} as const;
  writeFileSync(join(folder,'movie'),video,options);
  writeFileSync(join(folder,'poster'),cover,options);
  writeFileSync(join(folder,'receipt'),JSON.stringify({owner,id:t.id,requestId:t.requestId,data,videoSha:sha(video),coverSha:sha(cover)}),options);
  flush(folder);renameSync(folder,join(root,t.id));flush(root);
  return true;
}
