import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {openStore,tokenDigest} from '../apps/server/store.ts';
import {boot} from './helpers.ts';
const ticket=()=>({id:randomUUID(),requestId:randomUUID()});
const key=()=>randomBytes(24).toString('hex');
const clip=()=>({video:{key:key()+'.mp4',bytes:100},cover:{key:key()+'.jpg',bytes:10},width:360,height:640,durationMs:1000,hasAudio:false});
const begin=()=>({kind:'begin',expiresAt:Date.now()+60000} as const);
const cancel={kind:'cancel'} as const;
const query={kind:'query'} as const;
test('取消优先则永不投递，已投递的取消必须告知原序号，重开后不重复',async t=>{
 const app=await boot();t.after(app.cleanup);
 const a=tokenDigest((await app.store().pair('a',true)).token);
 const b=tokenDigest((await app.store().pair('b',true)).token);
 const other=tokenDigest((await app.store().pair('a',true)).token);
 let promotions=0;
 const early=ticket();
 const d=()=>app.store().videoDecision;
 assert.equal((await d()(a,early,cancel)).state,'cancelled');
 assert.equal((await d()(a,early,begin())).state,'cancelled');
 const sent:{seq:number;k:ReturnType<typeof ticket>;data:ReturnType<typeof clip>}[]=[];
 for(let i=0;i<12;i++){
   const k=ticket(),data=clip();
   const publish={kind:'publish',data,promote:async()=>{promotions++}} as const;
   assert.equal((await d()(a,k,begin())).state,'waiting');
   assert.equal((await d()(a,k,begin())).state,'waiting');
   assert.equal(await app.store().videoAccess(b,k.id),undefined);
   for(const stranger of [other,b])assert.equal((await d()(stranger,k,cancel)).state,'unauthorized');
   assert.equal((await d()(a,{...k,requestId:randomUUID()},cancel)).state,'conflict');
   const ops=i%2?[publish,cancel,publish]:[cancel,publish,cancel];
   const results=await Promise.all(ops.map(op=>d()(a,k,op)));
   if(i%2){
     const seq=sent.length+1;
     assert.deepEqual(results,[{state:'inserted',seq},{state:'existing',seq},{state:'existing',seq}]);
     sent.push({seq,k,data});
   }else assert.deepEqual(results.map(x=>x.state),['cancelled','cancelled','cancelled']);
 }
 assert.equal(promotions,6);
 await app.restart();
 assert.equal((await d()(a,early,begin())).state,'cancelled');
 const page=await app.store().history(null,null,'b');
 assert.equal(page.messages.length,6);
 assert.ok(!JSON.stringify(page).includes('.mp4'));
 for(const {k,data,seq} of sent){
   assert.deepEqual((await d()(a,k,query)),{state:'existing',seq});
   assert.deepEqual(await app.store().videoAccess(b,k.id),data);
   assert.equal(await app.store().videoAccess('bad',k.id),undefined);
   assert.equal(page.messages.find(m=>m.seq===seq)?.clip?.id,k.id);
   assert.deepEqual(await app.store().write(a,k.requestId,{text:'[视频]',attachmentId:null,replyPolicy:'human-only'}),{error:'client_id_conflict'});
   assert.equal(await app.store().recall(b,seq),'forbidden');
   assert.deepEqual(await app.store().recall(a,seq),{changed:true,key:null,clipId:k.id});
   assert.deepEqual(await d()(a,k,cancel),{state:'recalled',seq});
   assert.equal(await app.store().videoAccess(a,k.id),undefined);
 }
 await app.restart();
 assert.equal((await app.store().videoGarbage()).length,6);
 for(const {video_key,cover_key} of await app.store().videoGarbage())await app.store().collectedVideo(video_key,cover_key);
 assert.deepEqual(await app.store().videoGarbage(),[]);
 assert.ok((await app.store().history(null,null,'b')).messages.every(m=>m.recalled&&!m.clip));
});
test('故障不占消息号，临期与失效会话不能发布，文件字段仅接受内部受限形态',async t=>{
 let now=Date.now();
 const store=await openStore(undefined,()=>now);t.after(()=>store.close());
 await store.seedDemo();
 const a=tokenDigest((await store.pair('a',true)).token);
 const a2=tokenDigest((await store.pair('a',true)).token);
 const k=ticket(),pending={kind:'begin',expiresAt:now+1000} as const;
 const pub={kind:'publish',data:clip(),promote:async()=>{}} as const;
 const d=store.videoDecision;
 assert.equal((await d(a,k,pub)).state,'missing');
 assert.equal((await d(a,k,pending)).state,'waiting');
 for(const patch of [{durationMs:30001},{height:1281},{width:0},{video:{key:'../file',bytes:1}}]){
   assert.equal((await d(a,k,{...pub,data:{...pub.data,...patch}})).state,'invalid');
 }
 await assert.rejects(d(a,k,{...pub,promote:async()=>{throw Error('disk')}}),/disk/);
 assert.equal((await d(a,k,query)).state,'waiting');
 await assert.rejects(d(a,k,{...pub,promote:async()=>{now+=1001}}),/expired_video_delivery/);
 assert.equal((await d(a,k,pub)).state,'missing');
 assert.equal((await d(a,k,pending)).state,'expired');
 const j=ticket();
 await d(a,j,begin());await store.revokeOthers(a2);
 assert.equal((await d(a,j,pub)).state,'unauthorized');
 assert.equal((await d(a2,j,pub)).state,'unauthorized');
 assert.equal((await store.history(null,null,'a')).messages.length,0);
 const normal=await store.write(a2,randomUUID(),{text:'合成',attachmentId:null});
 assert.ok('message' in normal&&normal.message.seq===1);
});
test('旧编号和文件名不可重用，撤回后不复活旧链接',async t=>{
 const db=await openStore();t.after(()=>db.close());await db.seedDemo();
 const a=tokenDigest((await db.pair('a',true)).token);
 const d=db.videoDecision;
 const first=ticket(),second=ticket(),bad={...ticket(),id:first.id};
 const data=clip();let promoted=0;
 const send={kind:'publish',data,promote:async()=>{promoted++}} as const;
 await d(a,first,begin());
 assert.equal((await d(a,first,send)).state,'inserted');
 assert.equal((await d(a,bad,begin())).state,'conflict');
 await d(a,second,begin());
 for(const duplicate of [data,{...clip(),cover:data.cover},{...clip(),video:data.video}]){
   assert.equal((await d(a,second,{...send,data:duplicate})).state,'conflict');
 }
 const fake={...data,video:{...data.video,key:[data.video.key] as unknown as string}};
 assert.equal((await d(a,second,{...send,data:fake})).state,'invalid');
 await db.recall(a,1);
 assert.equal((await d(a,bad,begin())).state,'conflict');
 assert.equal((await d(a,bad,send)).state,'conflict');
 assert.equal((await d(a,second,send)).state,'conflict');
 assert.equal(await db.videoAccess(a,first.id),undefined);
 assert.equal(promoted,1);
});
