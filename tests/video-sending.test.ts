import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {boot} from './helpers.ts';
import {openVideoUploads} from '../apps/server/video/uploads.ts';
import {acceptClip} from '../apps/server/video/receipt.ts';
import type {DeliveryOptions} from '../apps/server/video/send.ts';
import {createVideoUpload} from '../apps/web/application/videoUpload.ts';
import {createVideoUploadHttpTransport} from '../apps/web/application/videoUploadHttp.ts';

const path='/api/room/video-uploads';
async function fixture(t:TestContext){
  const pending=await mkdtemp(join(tmpdir(),'nf-pending-'));
  const stagingDirectory=await mkdtemp(join(tmpdir(),'nf-stage-'));
  let stage:ReturnType<typeof openVideoUploads>;
  let jobs=0,busy=false,loseReceipt=false;
  let gate=async(signal:AbortSignal)=>signal.throwIfAborted();
  const daemon:DeliveryOptions['daemon']={
    begin:(a,b)=>stage.begin(a,b),
    append:(a,b,c,d,e)=>stage.append(a,b,c,d,e),
    status:(a,b)=>stage.status(a,b),
    async abandon(a,b){stage.abandon(a,b);},
    async process(actor,ticket,check,signal){
      jobs++;
      assert.ok(await check('claim',signal));
      const {lease}=stage.claim(actor,ticket.id);
      try{
        assert.ok(await check('read',signal));
        await gate(signal);
        assert.ok(await check('deliver',signal));
        stage.handoff(actor,ticket.id,lease,()=>acceptClip(pending,app.dir,actor.digest,ticket,{
          video:Buffer.from('film'),cover:Buffer.from('cover'),width:360,height:360,durationMs:2000,hasAudio:false}));
      }catch(error){
        stage.stopped(actor,ticket.id,lease,false);
        throw error;
      }
      if(loseReceipt)throw Error('lost worker reply');
    }
  };
  const app=await boot({delivery:{pending,daemon,canConvert:()=>!busy}});
  t.after(async()=>{
    await app.cleanup();stage?.close();
    for(const dir of [pending,stagingDirectory])await rm(dir,{recursive:true});
  });
  stage=openVideoUploads({stateDirectory:app.dir,stagingDirectory});
  const [me,peer]=await Promise.all(app.accounts.map(app.login));
  const room=await app.call('room',{cookie:me});
  const scope=(room.body as {videoScope:string}).videoScope;
  assert.match(scope,/^[a-zA-Z0-9_-]{43}$/);
  async function upload(){
    const transport=createVideoUploadHttpTransport({memberId:'a',scope,fetcher:(input,init)=>{
      const headers=new Headers(init?.headers);
      headers.set('cookie',me);headers.set('origin',app.origin);
      return fetch(app.origin+input,{...init,headers});
    }});
    const session=createVideoUpload(transport,new AbortController().signal);
    const ready=await session.send(new Blob([Buffer.alloc(1048580)]));
    const ticket={id:ready.id,requestId:transport.getRequestId()!};
    const send=(method='POST',cookie=me)=>fetch(app.origin+path+'/'+ready.id+(method==='DELETE'?'':'/send'),{
      method,headers:{cookie,origin:app.origin,'X-NF-Member':'a','X-NF-Video-Scope':scope,'X-NF-Video-Request-Id':ticket.requestId}});
    return {ticket,send,session};
  }
  return {app,me,peer,pending,upload,jobs:()=>jobs,block:(value:boolean)=>{busy=value;},
    gate:(fn:typeof gate)=>{gate=fn;},lose:()=>{loseReceipt=true;}};
}
test('未开放的房间不提供短片发送能力',async t=>{
  const app=await boot();t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]);
  assert.equal('videoScope' in ((await app.call('room',{cookie})).body as object),false);
  assert.equal((await app.call('room/video-uploads',{cookie,method:'POST',input:{}})).status,404);
});
test('分片就绪不入聊天，确认后双端实时收到一条，丢回执、重启、撤回均不会重复',async t=>{
  const host=await fixture(t),{app,me,peer}=host;
  const socket=app.connect(peer);await socket.open();
  const {ticket,send}=await host.upload();
  assert.deepEqual(await (await send('GET')).json(),{...ticket,state:'waiting'});
  assert.equal((await app.store().history(null,null,'b')).messages.length,0);
  assert.equal((await send('POST',peer)).status,401);
  host.block(true);
  assert.equal((await send()).status,503);
  assert.equal(host.jobs(),0);
  host.block(false);
  const response=await send();
  assert.equal(response.status,200);
  const expected={...ticket,state:'sent',seq:1};
  assert.deepEqual(await response.json(),expected);
  const event=await socket.next(x=>x.type==='message'&&x.message.clip?.id===ticket.id);
  assert.ok(event.type==='message'&&event.message.seq===1);
  assert.deepEqual(await (await send()).json(),expected);
  assert.equal((await send('DELETE')).status,409);
  await socket.close();
  await app.restart();
  assert.deepEqual(await (await send('GET')).json(),expected);
  assert.equal((await app.store().history(null,null,'b')).messages.length,1);
  assert.equal((await app.call('room/videos/'+ticket.id,{cookie:peer})).status,200);
  assert.equal((await app.call('room/messages/1',{method:'DELETE',cookie:me})).status,200);
  assert.deepEqual(await (await send('GET')).json(),{...ticket,state:'recalled'});
  assert.equal((await send()).status,410);
  assert.equal(host.jobs(),1);
  assert.deepEqual(await readdir(app.mediaRoot),[]);
});
test('处理中确认取消将中断转换，第二次提交不会重复开始',async t=>{
  const host=await fixture(t);
  const {send,ticket,session}=await host.upload();
  const entered=Promise.withResolvers<void>();
  host.gate(signal=>new Promise((resolve,reject)=>{
    entered.resolve();
    signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true});
  }));
  const first=send();
  await Promise.race([entered.promise,first.then(r=>assert.fail(String(r.status)))]);
  assert.equal((await send()).status,503);
  assert.equal(await session.cancel(),'cancelled');
  assert.equal((await first).status,410);
  assert.deepEqual(await (await send('GET')).json(),{...ticket,state:'cancelled'});
  assert.equal((await send()).status,410);
  assert.equal(host.jobs(),1);
  assert.deepEqual(await readdir(host.pending),[]);
  assert.equal((await host.app.store().history(null,null,'b')).messages.length,0);
});
test('交接完成后工作进程失联，重开服务复用已验证的文件',async t=>{
  const host=await fixture(t);
  const {ticket,send}=await host.upload();
  host.lose();
  assert.equal((await send()).status,503);
  assert.deepEqual(await readdir(host.pending),[ticket.id]);
  await host.app.restart();
  assert.deepEqual(await (await send()).json(),{...ticket,state:'sent',seq:1});
  assert.equal(host.jobs(),1);
  assert.deepEqual(await readdir(host.pending),[]);
});

test('数据库已提交却丢失回执，线上另一端只收到一次通知',async t=>{
  const host=await fixture(t),{app,peer}=host;
  const db=app.store(),original=db.videoDecision;
  const socket=app.connect(peer);await socket.open();
  const {send,ticket}=await host.upload();
  let dropped=false,pushes=0;
  db.videoDecision=async(a,t,op)=>{
    const r=await original(a,t,op);
    if(op.kind==='publish'&&r.state==='inserted'){
      dropped=true;
      throw Error('lost database acknowledgement');
    }
    return r;
  };
  db.push.notify=async()=>{pushes++;};
  assert.deepEqual(await (await send()).json(),{...ticket,state:'sent',seq:1});
  assert.ok(dropped);
  await socket.next(x=>x.type==='message'&&x.message.clip?.id===ticket.id);
  assert.equal((await send()).status,200);
  assert.equal((await send('GET')).status,200);
  assert.equal(pushes,1);
  assert.equal((await db.history(null,null,'b')).messages.length,1);
  await socket.close();
});

test('提交后通知前被本人其他会话撤回，不得广播旧内容或返回可播放结果',async t=>{
  const host=await fixture(t),{app,me}=host;
  const db=app.store(),read=db.publishedVideo;
  let pushes=0;
  db.push.notify=async()=>{pushes++;};
  for(const beforeRead of [true,false]){
    const {send,ticket}=await host.upload();
    db.publishedVideo=async seq=>{
      const recall=async()=>assert.equal((await app.call('room/messages/'+seq,{cookie:me,method:'DELETE'})).status,200);
      if(beforeRead)await recall();
      const snapshot=await read(seq);
      if(!beforeRead)await recall();
      return snapshot;
    };
    assert.equal((await send()).status,410);
    assert.deepEqual(await (await send('GET')).json(),{...ticket,state:'recalled'});
    assert.equal(pushes,0);
  }
});
