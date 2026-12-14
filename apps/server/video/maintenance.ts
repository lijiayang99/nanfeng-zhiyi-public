import {pinRoot} from './bridge.ts';
import {lstat,open} from 'node:fs/promises';
import {join} from 'node:path';
import {clipFloor,requireClipReader} from './floor.ts';
import {collectVideos,videoDelivery} from './promote.ts';
import type {Store} from '../store.ts';

async function exists(path:string) {
  try{await lstat(path);return true;}catch(e){
    if((e as NodeJS.ErrnoException).code==='ENOENT')return false;
    throw e;
  }
}

// No active publish transactions, before admitting requests or after
// the server has drained. Published clips never expire with an upload ticket.
export function clipMaintenance(store:Store,state:string,pending:string){
  const media=join(state,'media');
  async function active(){
    if(await exists(join(state,clipFloor)) || await exists(join(state,pinRoot)) || await store.requiresClipReader()){
      await requireClipReader(state);
      return true;
    }
    return false;
  }
  async function settle(){
    if(await exists(pending)){
      const result=await videoDelivery(store,pending,media).reconcile({live:true});
      if(result.invalid)throw Error('clip_reconcile_failed');
    }
    if(await exists(join(state,pinRoot)))throw Error('clip_reconcile_failed');
    while(await collectVideos(store,media)===16){ /* drain in bounded batches */ }
    if(await store.hasVideoGarbage())throw Error('blocked_clip_removal');
  }
  return {
    async begin(){
      const needed=await active();
      if(needed||await exists(pending))await settle().catch(()=>{
        console.error('Short clip maintenance pending; cold backup withheld.');
      });
    },
    async beforeCold(){
      if(!await active())return false;
      await settle();
      const {attachment_rows,regular_media_files,expired_uploads,...issues}=await store.auditForCold(media);
      if(Object.values(issues).some(n=>n!==0))throw Error('media_audit_failed');
      return true;
    }
  };
}

// Keep the permit absent on a crash, unsuccessful audit or unclean database
// shutdown. The next start invalidates it before any business request.
export async function markColdReady(state:string){
  const file=await open(join(state,'.clip-cold-ready'),'wx',0o600);
  try{await file.writeFile('clips-v1\n');await file.sync();}finally{await file.close();}
  const dir=await open(state,'r');
  try{await dir.sync();}finally{await dir.close();}
}
