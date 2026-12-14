import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { RequestError, uuid, type AuthenticatedRoute } from '../routes/shared.ts';

export type PlaybackGrant = { video:{key:string;bytes:number};cover:{key:string;bytes:number} };
// Must check session, owner / committed message, and recall in a single read.
// Undefined is indistinguishable from a missing clip. Never use a caller-supplied storage key.
export type AuthorizePlayback = (digest:string, id:string)=>Promise<PlaybackGrant|undefined>;
type Span={start:number;end:number};
const missing=()=>new RequestError(404,'not_found');

export function videoRange(input:string|undefined,size:number):Span|'invalid'|undefined {
  if (!input) return;
  // Only one range is served. Ignore unknown units and additional ranges.
  if (!/^bytes=/i.test(input) || input.includes(',')) return;
  const m=/^bytes=(\d*)-(\d*)$/i.exec(input);
  if (!m || !(m[1]||m[2])) return 'invalid';
  if (!m[1]) {
    const suffix=Number(m[2]);
    return suffix>0 ? {start:Math.max(0,size-suffix),end:size-1} : 'invalid';
  }
  const start=Number(m[1]),end=m[2]?Math.min(size-1,Number(m[2])):size-1;
  if (start>=size || start>end) return 'invalid';
  return {start,end};
}

const clipPath=/^\/api\/room\/videos\/([0-9a-f-]{36})(\/cover)?$/;
export const isVideoRead=(path:string)=>clipPath.test(path);
type Transfer={id:string;digest:string;cancel:()=>void};

export function playback(root:string,authorize:AuthorizePlayback) {
  const active=new Set<Transfer>();
  let closed=false;
  function stop(matches:(transfer:Transfer)=>boolean) {
    for (const entry of active) if(matches(entry)) entry.cancel();
  }
  const route:AuthenticatedRoute=async ({req,res,pathname,method,digest,session})=>{
    const match=clipPath.exec(pathname);
    if (!match || (method!=='GET' && method!=='HEAD')) return;
    const id=uuid(match[1]);
    if (!id) throw missing();
    const cover=!!match[2];
    const part=cover?'cover':'video';
    const remaining=session.expiresAt.getTime()-Date.now();
    if (!(remaining>0)) throw new RequestError(401,'unauthorized');
    if (closed || active.size>=12) throw new RequestError(503,'busy');
    const entry={id,digest,cancel:()=>res.destroy()};
    active.add(entry);
    const timeout=setTimeout(entry.cancel,Math.min(90_000,remaining));
    let file:FileHandle|undefined;
    try {
      const data=(await authorize(digest,id))?.[part];
      if (!data || res.destroyed) throw missing();
      const {key,bytes}=data;
      if (!(cover?/^[a-f0-9]{48}\.jpg$/:/^[a-f0-9]{48}\.mp4$/).test(key) ||
        !Number.isSafeInteger(bytes) || bytes<1 || bytes>(cover?512*1024:12*1024*1024)) throw missing();
      file=await open(join(root,key),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>undefined);
      if (!file) throw missing();
      const stat=await file.stat();
      if (!stat.isFile() || stat.size!==bytes) throw missing();
      const current=(await authorize(digest,id))?.[part];
      if (!current || current.key!==key || current.bytes!==bytes || res.destroyed || Date.now()>=session.expiresAt.getTime()) throw missing();
      const range=method==='GET'&&!req.headers['if-range'] ? videoRange(req.headers.range,bytes) : undefined;
      const headers={'Accept-Ranges':'bytes','Cache-Control':'private, no-store','Cross-Origin-Resource-Policy':'same-origin',
        'X-Content-Type-Options':'nosniff','Content-Type':cover?'image/jpeg':'video/mp4'};
      if (range==='invalid') {
        res.writeHead(416,{...headers,'Content-Range':'bytes */'+bytes,'Content-Length':0});
        res.end();return true;
      }
      const {start,end}=range??{start:0,end:bytes-1};
      res.writeHead(range?206:200,{...headers,'Content-Length':end-start+1,
        ...(range?{'Content-Range':'bytes '+start+'-'+end+'/'+bytes}:{})});
      if (method==='HEAD') res.end();
      else await pipeline(file.createReadStream({start,end,autoClose:false,highWaterMark:64*1024}),res);
      return true;
    } finally {
      clearTimeout(timeout);
      active.delete(entry);
      await file?.close();
    }
  };
  return {route,close(){closed=true;stop(()=>true);},revoke(id:string){stop(x=>x.id===id);},
    logout(digests:Set<string>){stop(x=>digests.has(x.digest));}};
}
