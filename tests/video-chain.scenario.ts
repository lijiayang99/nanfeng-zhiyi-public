import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {execFileSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {readFile,mkdir,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {boot} from './helpers.ts';
import {openVideoProcessor} from '../apps/server/video/processor.ts';
import {videoDelivery} from '../apps/server/video/promote.ts';
import {acceptClip} from '../apps/server/video/receipt.ts';
import {tokenDigest} from '../apps/server/store.ts';
import {startChat} from '../apps/server/http.ts';
import {stopVideo} from '../apps/web/stop-video.ts';
import {launch} from './e2e/browser.ts';
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

test('本机短片分片、断网续传、转码、二次重启、播放拖动和本人撤回',async t=>{
 const app=await boot();
 t.after(()=>app.cleanup());
 await app.media.init();
 const root=app.dir;
 const paths={stateDirectory:join(root,'state'),stagingDirectory:join(root,'staging'),workRoot:join(root,'work')};
 const pending=await mkdtemp(join(tmpdir(),'nf-publish-'));t.after(()=>rm(pending,{recursive:true}));
 for(const dir of Object.values(paths))await mkdir(dir,{mode:0o700});
 const owner=await app.login(app.accounts[0]);
 const actor={id:'a',digest:tokenDigest(owner.split('=')[1])};
 const movie=join(root,'generated.mp4');
 execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=6',
   '-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=6','-c:v','libx264','-preset','ultrafast',
   '-threads','1','-c:a','aac',movie],{timeout:15000});
 const bytes=await readFile(movie);
 const requestId=randomUUID();
 const init={requestId,bytes:bytes.length,sha256:sha(bytes)};
 let conversion=openVideoProcessor(paths);
 const {id}=conversion.uploads.begin(actor,init);
 const k={id,requestId};
 const first=bytes.subarray(0,1048576);
 assert.ok(bytes.length>first.length);
 conversion.uploads.append(actor,id,0,first,sha(first));
 await conversion.close();
 conversion=openVideoProcessor(paths);
 const resume=conversion.uploads.begin(actor,init);
 assert.equal(resume.id,id);assert.equal(resume.offset,first.length);
 let offset=resume.offset;
 while(offset<bytes.length){
   const part=bytes.subarray(offset,offset+1048576);
   offset=conversion.uploads.append(actor,id,offset,part,sha(part)).offset;
 }
 assert.equal((await app.store().videoDecision(actor.digest,k,{kind:'begin',expiresAt:resume.expiresAt})).state,'waiting');
 try{
   await conversion.process(actor,id,{
    authorized:async()=> (await app.store().videoDecision(actor.digest,k,{kind:'query'})).state==='waiting',
    accept:packet=>acceptClip(pending,root,actor.digest,k,packet)
   });
 }finally{await conversion.close();}
 await app.restart();
 const delivery=videoDelivery(app.store(),pending,app.mediaRoot);
 assert.equal((await delivery.reconcile()).kept,1);
 assert.deepEqual(await delivery.publish(actor.digest,k),{state:'inserted',seq:1});
 await app.restart();
 const store=app.store();
 assert.equal((await videoDelivery(store,pending,app.mediaRoot).publish(actor.digest,k)).state,'existing');
 const msg=(await store.history(null,null,'b')).messages[0];
 assert.equal(msg.clip?.hasAudio,true);assert.equal(msg.clip?.id,id);
 const path='/api/room/videos/'+id;
 const site=await startChat(store,app.media,new Map([['/',{contentType:'text/html',body:Buffer.from(
   '<video muted playsinline poster="'+path+'/cover" src="'+path+'"></video>')}]]),{port:0});
 const browser=await launch();
 try{
   const page=await browser.newPage();
   const events:number[]=[];
   page.on('response',r=>{if(r.url().endsWith(path))events.push(r.status())});
   assert.equal((await page.request.post(site.origin+'/api/session',{headers:{Origin:site.origin},data:app.accounts[1]})).status(),200);
   await page.goto(site.origin,{waitUntil:'domcontentloaded'});
   await page.evaluate(()=>document.querySelector('video')!.play());
   await page.waitForFunction(()=>document.querySelector('video')!.currentTime>.2,null,{timeout:5000});
   await page.evaluate(()=>document.querySelector('video')!.currentTime=4.2);
   await page.waitForFunction(()=>document.querySelector('video')!.currentTime>4.5,null,{timeout:5000});
   const ack=await fetch(site.origin+'/api/room/messages/1',{method:'DELETE',headers:{Cookie:owner,Origin:site.origin}});
   assert.equal(ack.status,200);
   await page.locator('video').evaluate(stopVideo);
   await page.waitForFunction(()=>{const v=document.querySelector('video')!;return !v.hasAttribute('src')&&!v.hasAttribute('poster')&&
     v.networkState===0&&v.readyState===0&&!v.buffered.length&&v.paused;},null,{timeout:3000});
   await page.reload({waitUntil:'domcontentloaded'});
   await page.waitForFunction(()=>document.querySelector('video')!.error!==null,null,{timeout:4000});
   assert.equal((await page.request.get(site.origin+path+'/cover')).status(),404);
   assert.ok(events.includes(206));assert.equal(events.at(-1),404);
   assert.equal(await videoDelivery(store,pending,app.mediaRoot).collect(),0);
   for(const dir of [pending,app.mediaRoot,paths.workRoot])assert.deepEqual(await readdir(dir),[]);
   console.log('synthetic',bytes.length,'bytes',msg.clip.durationMs,'ms',events);
 }finally{await browser.close();await site.close();}
});
