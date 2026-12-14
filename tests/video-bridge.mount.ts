// Offline only. Pass two existing writable mount points. Every operation is
// limited to new temporary children, never an existing store or media root.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {link,mkdir,mkdtemp,readFile,readdir,rm,stat,unlink,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {openStore,tokenDigest} from '../apps/server/store.ts';
import {videoDelivery} from '../apps/server/video/promote.ts';
import {clipMaintenance} from '../apps/server/video/maintenance.ts';
import {acceptClip} from '../apps/server/video/receipt.ts';
import {pinRoot} from '../apps/server/video/bridge.ts';

export const synthetic={video:Buffer.alloc(2*1024*1024+1,37),cover:Buffer.from('synthetic poster'),
  width:480,height:640,durationMs:3000,hasAudio:false};
export async function fixture(first:string,second:string){
  const a=await mkdtemp(join(first,'clip-state-'));
  let b:string|undefined,opened:Awaited<ReturnType<typeof openStore>>|undefined;
  async function cleanup(){
    try{await opened?.close();}
    finally{
      await rm(a,{recursive:true,force:true});
      if(b)await rm(b,{recursive:true,force:true});
    }
  }
  try{
    b=await mkdtemp(join(second,'clip-work-'));
    const state=join(a,'state'),media=join(state,'media'),pending=join(b,'pending');
    const scratch=join(b,'private'),pins=join(state,pinRoot);
    for(const dir of [state,media,pending,scratch])await mkdir(dir,{mode:0o700});
    const db=opened=await openStore();
    await db.seedDemo();
    const user=tokenDigest((await db.pair('a',true)).token);
    const delivery=videoDelivery(db,pending,media),ops=clipMaintenance(db,state,pending);
    async function stage(){
      const t={id:randomUUID(),requestId:randomUUID()};
      const decision=await db.videoDecision(user,t,{kind:'begin',expiresAt:Date.now()+3600000});
      assert.equal(decision.state,'waiting');
      // A real bind mount shares st_dev. For a two-filesystem stress test,
      // emulate the external producer on its own volume.
      acceptClip(pending,(await stat(state)).dev===(await stat(pending)).dev?state:scratch,user,t,synthetic);
      const input=join(pending,t.id),folder=join(pins,t.id);
      const r=JSON.parse(await readFile(join(input,'receipt'),'utf8'));
      const video=join(media,r.data.video.key),cover=join(media,r.data.cover.key);
      return {t,input,folder,video,cover,r};
    }
    return {a,state,pending,media,pins,db,user,delivery,ops,stage,cleanup};
  }catch(e){await cleanup();throw e;}
}

export async function across(first:string,second:string){
  const f=await fixture(first,second);
  try{
    const probe=join(f.pending,'probe');
    await writeFile(probe,'synthetic',{mode:0o600});
    await assert.rejects(link(probe,join(f.state,'probe')),{code:'EXDEV'});
    await unlink(probe);
    const {t,video,cover}=await f.stage();
    assert.deepEqual(await f.delivery.publish(f.user,t),{state:'inserted',seq:1});
    assert.deepEqual(await f.delivery.publish(f.user,t),{state:'existing',seq:1});
    assert.deepEqual(await readFile(video),synthetic.video);
    assert.deepEqual(await readFile(cover),synthetic.cover);
    assert.deepEqual(await readdir(f.pending),[]);
    await assert.rejects(stat(f.pins),{code:'ENOENT'});
    const snapshot=join(f.a,'snapshot');
    await mkdir(snapshot,{mode:0o700});
    await f.db.snapshot(f.media,snapshot);
    assert.equal((await readdir(join(snapshot,'media'))).length,2);
    assert.ok(await f.ops.beforeCold());
    const recall=await f.db.recall(f.user,1);
    assert.ok(typeof recall==='object'&&recall.changed);
    assert.equal(await f.delivery.collect(),1);
    assert.deepEqual(await readdir(f.media),[]);
    assert.ok(await f.ops.beforeCold());
    return {crossMount:true,files:2,commits:1,clean:true};
  }finally{await f.cleanup();}
}
if(import.meta.main){
  if(process.argv.length!==4)throw Error('Usage: node tests/video-bridge.mount.ts STATE_PARENT PENDING_PARENT');
  console.log(JSON.stringify(await across(resolve(process.argv[2]),resolve(process.argv[3]))));
}
