import {requireClipReader} from './floor.ts';
import {constants} from 'node:fs';
import {link,open,readdir,rmdir,unlink} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {discardPins,inspectPins,pins,preparePins,removeEmptyRoot,sameFile,stagedIds,stat,sync,verifySources,type Pin} from './bridge.ts';
import {validClip,type Ticket,type ClipData} from '../persistence/videos.ts';
import {privateDir,validId,ownerTag} from './receipt.ts';
import type {Store} from '../store.ts';

type Receipt=Ticket&{owner:string;data:ClipData;videoSha:string;coverSha:string};
const names=['movie','poster','receipt'];
async function remove(path:string){
  try{await unlink(path);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
}
async function read(path:string,max:number){
  const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const info=await f.stat();
    if(!info.isFile()||info.uid!==process.getuid?.()||(info.mode&0o077)||info.size<1||info.size>max)throw Error('invalid_file');
    return await f.readFile('utf8');
  }finally{await f.close();}
}

async function metadata(root:string,id:string){
  if(!validId(id))throw Error('invalid_id');
  const folder=join(root,id);
  privateDir(folder);
  const receipt:Receipt=JSON.parse(await read(join(folder,'receipt'),1024));
  if(typeof receipt.owner!=='string'||!/^[a-f0-9]{64}$/.test(receipt.owner)||receipt.id!==id||!validId(receipt.requestId)||!validClip(receipt.data)||
    ![receipt.videoSha,receipt.coverSha].every(value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value)))throw Error('invalid_receipt');
  return receipt;
}

async function discard(folder:string){
  // Never follow links, recurse or remove files not written by the supervisor.
  for(const name of names)await remove(join(folder,name));
  await rmdir(folder);
}

export function videoDelivery(store:Store,root:string,media:string){
  const state=dirname(media);
  privateDir(root);
  if(root===state||root.startsWith(state+'/')||state.startsWith(root+'/')||privateDir(state)!==privateDir(media))
    throw Error('invalid_roots');
  const paths=(x:Receipt)=>pins(state,x.id,[
    {name:'movie',from:join(root,x.id,'movie'),to:join(media,x.data.video.key),bytes:x.data.video.bytes,sha:x.videoSha},
    {name:'poster',from:join(root,x.id,'poster'),to:join(media,x.data.cover.key),bytes:x.data.cover.bytes,sha:x.coverSha}
  ]);
  async function pin(file:Pin){
    try{await link(file.stage,file.to);}
    catch(e){
      if((e as NodeJS.ErrnoException).code!=='EEXIST'||
          (!await sameFile(file.stage,file.to)&&!await sameFile(file.from,file.to)))throw e;
    }
  }
  async function unpin(entries:Pin[]){
    for(const file of entries)
      if(await sameFile(file.stage,file.to)||await sameFile(file.from,file.to))await remove(file.to);
    await sync(media);
  }
  // Single app daemon. Folder cleanup is serialized with publishing.
  const working=new Set<string>();
  return {
    async hasReceipt(id:string){
      return validId(id)&&!!(await stat(join(root,id)))?.isDirectory();
    },
    async publish(digest:string,t:Ticket,signal?:AbortSignal){
      if(working.has(t.id))throw Error('busy');
      working.add(t.id);
      try{
        const status=await store.videoDecision(digest,t,{kind:'query'});
        if(status.state!=='waiting')return status;
        const x=await metadata(root,t.id);
        if(x.owner!==ownerTag(digest)||x.requestId!==t.requestId)throw Error('wrong_ticket');
        const entries=paths(x);
        await verifySources(entries,signal);
        signal?.throwIfAborted();
        await requireClipReader(state);
        await preparePins(state,t.id,entries,signal);
        signal?.throwIfAborted();
        const outcome=await store.videoDecision(digest,t,{kind:'publish',data:x.data,promote:async()=>{
          try{
            signal?.throwIfAborted();
            for(const file of entries)await pin(file);
            await sync(media);
            signal?.throwIfAborted();
          }catch(error){await unpin(entries);throw error;}
        }});
        // Do not remove either permanent file on a lost database response.
        // Restart reconciliation uses the authoritative message row.
        if(outcome.state==='inserted'||outcome.state==='existing'){
          // Remove state pins first. An interruption always leaves the
          // authoritative receipt available to identify remaining pins.
          await discardPins(state,t.id,entries).then(()=>discard(join(root,t.id))).catch(()=>{});
        }
        return outcome;
      }finally{working.delete(t.id);}
    },
    // Live producers own .making-* until the atomic directory rename. Offline
    // repair can also inspect interrupted writes with all producers stopped.
    async reconcile({live=false}={}){
      const result={kept:0,cleaned:0,invalid:0};
      const staged=new Set(await stagedIds(state));
      for(const id of new Set([...await readdir(root),...staged])){
        if(staged.has(id)&&!validId(id)){result.invalid++;continue;}
        const partial=/^\.making-[a-zA-Z0-9]{6}$/.test(id);
        if(live&&partial)continue;
        if((!validId(id)&&!partial)||working.has(id))continue;
        working.add(id);
        try{
          const folder=join(root,id);
          privateDir(folder);
          if(!partial){
            const status=await store.videoReceiptState(id);
            const x=await metadata(root,id).catch(()=>undefined);
            if(staged.has(id)){
              if(!x)throw Error('missing_pin_receipt');
              const entries=paths(x);
              await verifySources(entries);
              if(!await inspectPins(state,id,entries,status==='sent'))throw Error('missing_pin');
              if(status!=='sent')await unpin(entries);
              await discardPins(state,id,entries);
              if(status==='waiting'){result.kept++;continue;}
            }else if(status!=='sent'){
              if(x)await unpin(paths(x));
              else {
                // A malformed receipt with linked files requires offline repair.
                // Never guess which names in the permanent store to delete.
                for(const name of ['movie','poster']){
                  const info=await stat(join(folder,name));
                  if(info&&(!info.isFile()||info.nlink>1))throw Error('linked_invalid_receipt');
                }
              }
              if(status==='waiting'&&x){result.kept++;continue;}
            }
          }
          await discard(folder);
          result.cleaned++;
        }catch{result.invalid++;}finally{working.delete(id);}
      }
      await removeEmptyRoot(state);
      return result;
    },
    async collect(){
      return collectVideos(store,media);
    },
  };
}

export async function collectVideos(store:Store,media:string){
  let count=0;
  for(const {video_key:v,cover_key:c} of await store.videoGarbage()){
    if(!/^[a-f0-9]{48}\.mp4$/.test(v)||!/^[a-f0-9]{48}\.jpg$/.test(c))throw Error('invalid_recall');
    await remove(join(media,v));await remove(join(media,c));await sync(media);
    await store.collectedVideo(v,c);
    count++;
  }
  return count;
}
