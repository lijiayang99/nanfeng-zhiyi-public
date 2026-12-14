import {lstat,realpath} from 'node:fs/promises';
import {dirname} from 'node:path';
import {Socket} from 'node:net';
import {parseVideoUploadProgress,videoUploadFaults,VIDEO_CHUNK_BYTES,type VideoUploadStart} from '../../../packages/contracts/video-upload.ts';
import {UploadFault,type UploadIdentity} from './uploads.ts';
import {ShortVideoError} from './mp4.ts';
import {channel,exact,maxClients,processMs,uploadMs,validPath,type Phase} from './daemon-wire.ts';
import type {VideoUploadGuard,VideoUploadStore} from './upload-route.ts';
import type {Ticket} from '../persistence/videos.ts';

type Authorize=(phase:Phase,signal:AbortSignal)=>Promise<boolean>;
const failures=['busy','canceled','timeout','unsupported','limit','invalid','worker','cleanup'] as const;
function storage():never{throw new UploadFault('storage');}
async function endpoint(path:string){
  if(!validPath(path))storage();
  const dir=dirname(path);
  const [root,file,canonical]=await Promise.all([lstat(dir),lstat(path),realpath(dir)]);
  if(dir!==canonical||!root.isDirectory()||root.uid!==process.getuid?.()||(root.mode&0o7777)!==0o700||
    !file.isSocket()||file.uid!==root.uid||file.nlink!==1||(file.mode&0o7777)!==0o600)storage();
}

export function connectVideoDaemon(socketPath:string){
  let active=0;
  async function rpc(actor:UploadIdentity,request:Record<string,unknown>,signal:AbortSignal,
      verify?:VideoUploadGuard['verify'],authorized?:Authorize,part?:Buffer){
    if(active>=maxClients)throw new UploadFault('busy');
    if(signal.aborted)throw new ShortVideoError('canceled');
    if(part&&(!Buffer.isBuffer(part)||part.buffer instanceof SharedArrayBuffer||!part.length||part.length>VIDEO_CHUNK_BYTES))
      throw new UploadFault('invalid');
    const socket=new Socket();
    const link=channel(socket,false);
    const stages=authorized?['claim','read','deliver','confirm']:verify?['upload']:[];
    let timeout=false,denied=false;
    const timer=setTimeout(()=>{timeout=true;link.cancel();},authorized?processMs:uploadMs);
    const stopped=Promise.withResolvers<void>();
    link.signal.addEventListener('abort',()=>stopped.resolve(),{once:true});
    signal.addEventListener('abort',link.cancel,{once:true});
    active++;
    try{
      await endpoint(socketPath);
      if(link.signal.aborted)storage();
      socket.connect({path:socketPath});
      link.send({...request,actor:{id:actor.id,digest:actor.digest}},part);
      for(;;){
        const {msg}=await link.read();
        if('phase' in msg&&exact(msg,'phase','nonce')){
          if(denied||!stages.length||msg.phase!==stages.shift()||typeof msg.nonce!=='string'||!/^[a-f0-9]{32}$/.test(msg.nonce))storage();
          const check=async()=>{
            try{
              // Liveness check after deliver. No fourth authorization or
              // durable action in this client.
              if(authorized&&msg.phase==='confirm')return !signal.aborted;
              if(authorized)return (await authorized(msg.phase as Phase,link.signal))===true;
              if(!verify)return false;
              await verify();
              return true;
            }catch{return false;}
          };
          const ok=await Promise.race([check(),stopped.promise]);
          if(link.signal.aborted)storage();
          denied=ok!==true;
          link.send({nonce:msg.nonce,ok});
          continue;
        }
        if('error' in msg&&exact(msg,'error','code')){
          const upload=videoUploadFaults.find(code=>code===msg.code);
          const failure=failures.find(code=>code===msg.code);
          if(msg.error==='upload'&&upload)throw new UploadFault(upload);
          if(msg.error==='process'&&failure)throw new ShortVideoError(failure);
          storage();
        }
        if(denied||stages.length||!exact(msg,'result'))storage();
        if(request.op==='process'||request.op==='abandon'){
          if(msg.result!==true)storage();
          return;
        }
        const raw=msg.result;
        if(!exact(raw,'id','offset','bytes','expiresAt','ready'))storage();
        const parsed=parseVideoUploadProgress(raw,raw.bytes as number);
        if(!parsed||(request.id!==undefined&&parsed.id!==request.id)||
          (request.op==='begin'&&parsed.bytes!==(request.input as VideoUploadStart).bytes))storage();
        return parsed;
      }
    }catch(error){
      if(signal.aborted)throw new ShortVideoError('canceled');
      if(timeout)throw new ShortVideoError('timeout');
      if(error instanceof UploadFault||error instanceof ShortVideoError)throw error;
      storage();
    }finally{
      active--;
      signal.removeEventListener('abort',link.cancel);
      clearTimeout(timer);
      link.cancel();
    }
  }
  const uploads={
    async begin(actor:UploadIdentity,input:VideoUploadStart,g:VideoUploadGuard){
      return (await rpc(actor,{op:'begin',input},g.signal,()=>g.verify()))!;
    },
    async status(actor:UploadIdentity,id:string,g:VideoUploadGuard){
      return (await rpc(actor,{op:'status',id},g.signal,()=>g.verify()))!;
    },
    async append(actor:UploadIdentity,id:string,offset:number,bytes:Buffer,hash:string,g:VideoUploadGuard){
      return (await rpc(actor,{op:'append',id,offset,hash,length:bytes.length},g.signal,()=>g.verify(),undefined,bytes))!;
    },
  } satisfies VideoUploadStore;
  return {...uploads,
    async abandon(actor:UploadIdentity,id:string){
      await rpc(actor,{op:'abandon',id},new AbortController().signal);
    },
    async process(actor:UploadIdentity,ticket:Ticket,authorized:Authorize,signal:AbortSignal){
      await rpc(actor,{op:'process',ticket},signal,undefined,authorized);
    },
  };
}
