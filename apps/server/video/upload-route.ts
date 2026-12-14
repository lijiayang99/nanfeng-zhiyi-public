import {VIDEO_PART_MS} from '../../../packages/contracts/video-upload.ts';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  VIDEO_CHUNK_BYTES, VIDEO_INPUT_BYTES, videoUploadFaults, type VideoUploadFault,
  type VideoUploadProgress, type VideoUploadStart,
} from '../../../packages/contracts/video-upload.ts';
import { json, readBody, RequestError, type AuthenticatedRequest, type AuthenticatedRoute } from '../routes/shared.ts';

const root = '/api/room/video-uploads';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const limitWindow = 60_000;
type Member = 'a' | 'b';
type Result<T> = T | Promise<T>;

export type VideoUploadActor = { id:Member; digest:string };
export type VideoUploadGuard = { signal:AbortSignal; verify():Promise<void> };
export type VideoUploadStore = {
  begin(actor:VideoUploadActor, input:VideoUploadStart, guard:VideoUploadGuard):Result<VideoUploadProgress>;
  status(actor:VideoUploadActor, id:string, guard:VideoUploadGuard):Result<VideoUploadProgress>;
  append(actor:VideoUploadActor, id:string, offset:number, data:Buffer, sha256:string, guard:VideoUploadGuard):Result<VideoUploadProgress>;
};

// Return this only alongside an already verified login response. It does not authorize by itself.
export function videoUploadScope(token:string, member:Member) {
  return createHmac('sha256',token).update('nf/video/http/v1/'+member).digest('base64url');
}

export function currentActor(request:AuthenticatedRequest):VideoUploadActor {
  const { req, session, token, digest } = request;
  const id=session.id, scope=req.headers['x-nf-video-scope'];
  if ((id!=='a'&&id!=='b') || req.headers['x-nf-member']!==id || typeof scope!=='string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(scope) || !timingSafeEqual(Buffer.from(scope),Buffer.from(videoUploadScope(token,id))))
    throw new RequestError(401,'unauthorized');
  return { id,digest };
}

function contentType(request:AuthenticatedRequest, expected:string) {
  const header=request.req.headers['content-type'];
  if (header?.split(';',1)[0].trim().toLowerCase()!==expected) throw new RequestError(415,'invalid');
}

async function startInput(request:AuthenticatedRequest) {
  contentType(request,'application/json');
  const raw=await readBody(request.req,512);
  let input:unknown;
  try { input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)); }
  catch { throw new RequestError(400,'invalid'); }
  if (!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length!==3)
    throw new RequestError(400,'invalid');
  const {requestId,bytes,sha256:hash}=input as Record<string,unknown>;
  if(typeof requestId!=='string'||!uuid.test(requestId)||typeof hash!=='string'||!sha256.test(hash)||
    typeof bytes!=='number'||!Number.isSafeInteger(bytes)||bytes<1||bytes>VIDEO_INPUT_BYTES)
    throw new RequestError(400,'invalid');
  return { requestId,bytes,sha256:hash };
}

const faultStatus:Record<VideoUploadFault,number>={
  invalid:400,unauthorized:401,not_found:404,gone:404,conflict:409,checksum:422,capacity:429,busy:503,storage:503,
};

export function createVideoUploadRoutes({ uploads, session, cancel, now=Date.now, requestsPerMinute=96,
  cancelsPerMinute=16, deadlineMs=VIDEO_PART_MS }: {
  uploads:VideoUploadStore;
  session(digest:string):Result<{id:string}|undefined|null>;
  // The application decides whether cancellation is permitted and records it before reporting success.
  cancel(actor:VideoUploadActor,id:string,requestId:string,guard:VideoUploadGuard):Result<void>;
  now?:()=>number; requestsPerMinute?:number; cancelsPerMinute?:number; deadlineMs?:number;
}):AuthenticatedRoute {
  const budget=() => ({ start:0, regular:0, cancel:0, activeBody:false, activeReads:0, activeCancel:false });
  const buckets={ a:budget(), b:budget() };

  return async request => {
    const {pathname,method,url,req,res}=request;
    if(pathname!==root&&!pathname.startsWith(root+'/'))return;
    if(url.search)throw new RequestError(400,'invalid');
    const parts=pathname.slice(root.length).split('/');
    const id=parts[1], offset=Number(parts[3]);
    const begin=pathname===root&&method==='POST';
    const legalId=typeof id==='string'&&uuid.test(id);
    const append=method==='PUT'&&legalId&&parts.length===4&&parts[2]==='parts'&&/^(0|[1-9][0-9]{0,7})$/.test(parts[3]);
    const status=method==='GET'&&legalId&&parts.length===2;
    const deleting=method==='DELETE'&&legalId&&parts.length===2;
    if(!begin&&!append&&!status&&!deleting)throw new RequestError(404,'not_found');

    const actor=currentActor(request);
    const bucket=buckets[actor.id];
    const at=now();
    if(at<bucket.start||at-bucket.start>=limitWindow){bucket.start=at;bucket.regular=0;bucket.cancel=0;}
    const body=begin||append;
    if ((body&&bucket.activeBody) || (status&&bucket.activeReads>=2) || (deleting&&bucket.activeCancel) ||
        (deleting?bucket.cancel>=cancelsPerMinute:bucket.regular>=requestsPerMinute))
      throw new RequestError(429,'busy');
    if(deleting)bucket.cancel++;else bucket.regular++;
    if(body)bucket.activeBody=true;
    if(status)bucket.activeReads++;
    if(deleting)bucket.activeCancel=true;

    const controller=new AbortController();
    const disconnected=()=>controller.abort();
    res.once('close',disconnected);
    req.once('aborted',disconnected);
    const timer=setTimeout(()=>{controller.abort();res.destroy();},deadlineMs);
    const { signal }=controller;
    const guard:VideoUploadGuard={signal,async verify(){
      if(signal.aborted||res.destroyed||req.aborted)throw new RequestError(400,'upload_interrupted');
      const active=await session(actor.digest);
      if(active?.id!==actor.id)throw new RequestError(401,'unauthorized');
      if(signal.aborted||res.destroyed||req.aborted)throw new RequestError(400,'upload_interrupted');
    }};

    try{
      await guard.verify();
      let progress:VideoUploadProgress;
      if(begin){
        const input=await startInput(request);
        await guard.verify();
        progress=await uploads.begin(actor,input,guard);
      }else if(append){
        contentType(request,'application/octet-stream');
        const hash=req.headers['x-nf-video-chunk-sha256'];
        if(offset%VIDEO_CHUNK_BYTES!==0||offset>=VIDEO_INPUT_BYTES||typeof hash!=='string'||!sha256.test(hash))
          throw new RequestError(400,'invalid');
        const bytes=await readBody(req,VIDEO_CHUNK_BYTES);
        try {
          if(!bytes.length)throw new RequestError(400,'invalid');
          await guard.verify();
          progress=await uploads.append(actor,id,offset,bytes,hash,guard);
        } finally { bytes.fill(0); }
      }else if(deleting){
        const requestId=req.headers['x-nf-video-request-id'];
        if(typeof requestId!=='string'||!uuid.test(requestId)||req.headers['transfer-encoding']||
          (req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))throw new RequestError(400,'invalid');
        await cancel(actor,id,requestId,guard);
        await guard.verify();
        res.writeHead(204,{'Cache-Control':'no-store'}).end();
        return true;
      }else progress=await uploads.status(actor,id,guard);
      await guard.verify();
      const {id:uploadId,offset:confirmed,bytes,expiresAt,ready}=progress;
      return json(res,200,{id:uploadId,offset:confirmed,bytes,expiresAt,ready});
    }catch(error){
      if(error instanceof RequestError&&error.status===401)throw error;
      // Recheck before projecting any storage fault. Never disclose an error's offset or diagnostics.
      await guard.verify();
      if(error instanceof RequestError)throw error;
      const code=error&&typeof error==='object'&&'code' in error?error.code:undefined;
      const known=videoUploadFaults.find(value=>value===code);
      throw new RequestError(known?faultStatus[known]:503,known??'storage');
    }finally{
      if(body)bucket.activeBody=false;
      if(status)bucket.activeReads--;
      if(deleting)bucket.activeCancel=false;
      clearTimeout(timer);
      res.off('close',disconnected);
      req.off('aborted',disconnected);
    }
  };
}
