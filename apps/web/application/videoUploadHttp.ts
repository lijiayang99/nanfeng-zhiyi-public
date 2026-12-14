import { VIDEO_CONVERT_MS, VIDEO_PART_MS, videoUploadFaults, type VideoUploadFault } from '../../../packages/contracts/video-upload.ts';
import { VideoUploadError, type VideoUploadTransport } from './videoUpload.ts';

const root='/api/room/video-uploads';
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type VideoSendReceipt =
  { id:string; requestId:string } & ({state:'sent';seq:number}|{state:'waiting'|'cancelled'|'recalled'});

function faultFor(status:number,value:unknown):VideoUploadFault|'transport' {
  const error=value&&typeof value==='object'&&'error' in value?value.error:undefined;
  if(status===401||status===403)return 'unauthorized';
  if(status===404||status===410)return error==='gone'||status===410?'gone':'not_found';
  const known=videoUploadFaults.find(code=>code===error);
  if(status===429)return known==='capacity'?'capacity':'busy';
  if(status===503)return known==='busy'?'busy':'storage';
  if(status===409)return 'conflict';
  if(status===422)return 'checksum';
  if(status===400||status===413||status===415)return 'invalid';
  return 'transport';
}

// One transport per upload; keep its original scope and requestId through all retries.
export function createVideoUploadHttpTransport({memberId,scope,fetcher=globalThis.fetch,timeoutMs=15_000}:{
  memberId:'a'|'b';scope:string;fetcher?:typeof fetch;timeoutMs?:number;
}):VideoUploadTransport&{
  getRequestId():string|undefined;
  delivery(id:string,method:'GET'|'POST',signal:AbortSignal):Promise<VideoSendReceipt>;
} {
  if((memberId!=='a'&&memberId!=='b')||typeof scope!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(scope))
    throw new VideoUploadError('unauthorized');
  let requestId:string|undefined;

  async function request(path:string, parent:AbortSignal, init:RequestInit, noContent=false, deadline=timeoutMs) {
    const controller=new AbortController();
    const stop=()=>controller.abort();
    if(parent.aborted)throw new VideoUploadError('cancelled');
    parent.addEventListener('abort',stop,{once:true});
    const timer=setTimeout(stop,deadline);
    try {
      const response=await fetcher(path,{...init,credentials:'same-origin',cache:'no-store',redirect:'error',
        signal:controller.signal,headers:{...init.headers,'X-NF-Member':memberId,'X-NF-Video-Scope':scope}});
      if(controller.signal.aborted)throw new VideoUploadError('transport');
      if(noContent&&response.status===204)return undefined;
      const value:unknown=await response.json().catch(()=>undefined);
      if(controller.signal.aborted)throw new VideoUploadError('transport');
      if(!response.ok)throw new VideoUploadError(faultFor(response.status,value));
      if(noContent||response.status!==200||value===undefined)throw new VideoUploadError('invalid_progress');
      return value;
    }finally{
      clearTimeout(timer);
      parent.removeEventListener('abort',stop);
    }
  }

  function resource(id:string){
    if(!uuid.test(id))throw new VideoUploadError('invalid');
    return root+'/'+id;
  }

  function deliveryHeaders(){
    if(!requestId)throw new VideoUploadError('invalid');
    return {'X-NF-Video-Request-Id':requestId};
  }

  return {
    async begin(input,signal){
      if(!uuid.test(input.requestId)||(requestId&&input.requestId!==requestId))throw new VideoUploadError('invalid');
      requestId=input.requestId;
      return request(root,signal,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
    },
    async status(id,signal){return request(resource(id),signal,{method:'GET'});},
    async append(id,offset,data,hash,signal){
      return request(resource(id)+'/parts/'+offset,signal,{method:'PUT',body:data,
        headers:{'Content-Type':'application/octet-stream','X-NF-Video-Chunk-SHA256':hash}},false,timeoutMs===15_000?VIDEO_PART_MS+2000:timeoutMs);
    },
    async abandon(id,signal){
      await request(resource(id),signal,{method:'DELETE',headers:deliveryHeaders()},true);
    },
    async delivery(id,method,signal) {
      const value = await request(resource(id)+'/send',signal,{method,headers:deliveryHeaders()},false,
        method === 'POST' ? Math.max(timeoutMs,VIDEO_CONVERT_MS+15_000) : timeoutMs);
      if (!value || typeof value!=='object' || !requestId) throw new VideoUploadError('invalid_progress');
      const {id:returnedId,requestId:returnedRequest,state,seq}=value as Record<string,unknown>;
      if (returnedId===id && returnedRequest===requestId) {
        if (state==='sent' && typeof seq==='number' && Number.isSafeInteger(seq) && seq>0) return {id,requestId,state,seq};
        if (method==='GET' && (state==='waiting'||state==='cancelled'||state==='recalled')) return {id,requestId,state};
      }
      throw new VideoUploadError('invalid_progress');
    },
    getRequestId:()=>requestId,
  };
}
