import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync,existsSync,linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,unlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {test,type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {channel} from '../apps/server/video/daemon-wire.ts';
import {connectVideoDaemon} from '../apps/server/video/daemon.ts';
import {startVideoDaemon} from '../apps/server/video/daemon-service.ts';
import {VIDEO_CHUNK_BYTES} from '../packages/contracts/video-upload.ts';

const actor={id:'a',digest:'a'.repeat(64)};
const other={...actor,digest:'b'.repeat(64)};
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const allowed=async()=>true;
const guard={signal:new AbortController().signal,verify:async()=>{}};
const has=(code:string)=>(e:unknown)=>e instanceof Error&&e.message===code;
const entry=resolve('apps/server/video/daemon-service.ts');

async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'dv-'));
  t.after(()=>rmSync(root,{force:true,recursive:true}));
  const [stateDirectory,stagingDirectory,workRoot,pending,socketDir]=['state','stage','work','pending','s'].map(name=>{
    const dir=join(root,name);
    mkdirSync(dir,{mode:0o700});
    return dir;
  });
  const socketPath=join(socketDir,'v');
  const paths={stateDirectory,stagingDirectory,workRoot,pending,socketPath};
  const env={HOME:root,TMPDIR:root,PATH:'/usr/bin',LANG:'C',OPENBLAS_NUM_THREADS:'1'};
  const client=connectVideoDaemon(socketPath);
  async function start(){
    const child=spawn(process.execPath,[entry,...Object.values(paths)],{env,cwd:root,stdio:['ignore','pipe','pipe']});
    const closed=once(child,'close');
    async function stop(signal:NodeJS.Signals='SIGTERM'){
      if(child.exitCode===null&&child.signalCode===null)child.kill(signal);
      const [code]=await closed;
      if(signal==='SIGTERM')assert.equal(code,0);
    }
    t.after(async()=>{
      if(child.exitCode===null&&child.signalCode===null)await stop('SIGKILL');
    });
    const ready=await Promise.race([once(child.stdout,'data').then(([b])=>String(b).trim()),closed.then(()=>'' )]);
    assert.equal(ready,'Video daemon ready.');
    assert.equal(lstatSync(socketPath).mode&0o777,0o600);
    return {stop};
  }
  const service=await start();
  function sample(){
    const file=join(root,'generated.mp4');
    const made=spawnSync('/usr/bin/ffmpeg',['-y','-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=6',
      '-f','lavfi','-i','sine=frequency=400:sample_rate=44100:duration=6','-c:v','libx264','-preset','ultrafast',
      '-c:a','aac','-threads','1',file],{env,cwd:root,timeout:16000});
    assert.equal(made.status,0);
    const input=readFileSync(file);
    assert.ok(input.length>VIDEO_CHUNK_BYTES);
    return input;
  }
  async function stage(data:Buffer){
    const input={requestId:randomUUID(),bytes:data.length,sha256:sha(data)};
    const {id}=await client.begin(actor,input,guard);
    let offset=0;
    while(offset<data.length){
      const part=data.subarray(offset,offset+VIDEO_CHUNK_BYTES);
      offset=(await client.append(actor,id,offset,part,sha(part),guard)).offset;
    }
    const progress=await client.begin(actor,input,guard);
    assert.equal(progress.id,id);
    assert.equal(progress.ready,true);
    return {id,requestId:input.requestId};
  }
  return {root,paths,service,start,client,sample,stage};
}

test('独立进程分片转码、并发忙、三次复核、票据绑定和退出清理',{timeout:35_000},async t=>{
  const {paths,service,client,sample,stage}=await fixture(t);
  const input=sample(), ticket=await stage(input);
  await assert.rejects(client.status(other,ticket.id,guard),has('not_found'));
  await assert.rejects(client.process(actor,{...ticket,requestId:randomUUID()},allowed,guard.signal),has('conflict'));
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const phases:string[]=[];
  const task=client.process(actor,ticket,async phase=>{
    phases.push(phase);
    if(phase==='claim'){entered.resolve();await release.promise;}
    return true;
  },guard.signal);
  await entered.promise;
  await assert.rejects(client.process(actor,ticket,allowed,guard.signal),has('busy'));
  release.resolve();
  await task;
  assert.deepEqual(phases,['claim','read','deliver']);
  const dest=join(paths.pending,ticket.id);
  const receipt=readFileSync(join(dest,'receipt'),'utf8');
  const x=JSON.parse(receipt);
  assert.equal(x.id,ticket.id);
  assert.equal(x.requestId,ticket.requestId);
  assert.equal(x.data.hasAudio,true);
  assert.equal(x.data.width,640);
  assert.equal(x.data.height,360);
  assert.ok(x.data.durationMs>=6000&&x.data.durationMs<6100);
  assert.equal(x.videoSha,sha(readFileSync(join(dest,'movie'))));
  assert.equal(x.coverSha,sha(readFileSync(join(dest,'poster'))));
  assert.equal(receipt.includes(actor.digest),false);
  assert.deepEqual(readdirSync(paths.stateDirectory),[]);
  assert.deepEqual(readdirSync(paths.workRoot),[]);
  await assert.rejects(client.status(actor,ticket.id,guard),has('gone'));
  await client.abandon(actor,ticket.id);
  assert.equal(readFileSync(join(dest,'receipt'),'utf8'),receipt);
  await service.stop();
  assert.equal(existsSync(paths.socketPath),false);
  for(const name of readdirSync(paths.stagingDirectory))
    assert.equal(readFileSync(join(paths.stagingDirectory,name)).includes(actor.digest),false);
});

test('拒绝授权、断线、失效会话与放弃均不交接，重启保留未完成输入',{timeout:45_000},async t=>{
  const {paths,service,client,start,sample,stage}=await fixture(t);
  const data=sample();
  const denied={...guard,verify:async()=>{throw Error('not a public diagnostic');}};
  const input={requestId:randomUUID(),bytes:data.length,sha256:sha(data)};
  await assert.rejects(client.begin(actor,input,denied),has('unauthorized'));
  const ticket=await stage(data);
  await assert.rejects(client.process(actor,ticket,async phase=>phase!=='read',guard.signal),has('unauthorized'));
  assert.equal((await client.status(actor,ticket.id,guard)).ready,true);
  const abort=new AbortController();
  await assert.rejects(client.process(actor,ticket,async phase=>{
    if(phase==='deliver')abort.abort();
    return true;
  },abort.signal),has('canceled'));
  await wait(120);
  assert.deepEqual(readdirSync(paths.pending),[]);
  // The RPC died. No durable user cancellation was recorded.
  assert.equal((await client.status(actor,ticket.id,guard)).ready,true);
  await client.process(actor,ticket,allowed,guard.signal);
  assert.ok(existsSync(join(paths.pending,ticket.id,'receipt')));
  await assert.rejects(client.status(actor,ticket.id,guard),has('gone'));
  rmSync(join(paths.pending,ticket.id),{recursive:true});
  const next=await stage(data);
  const entering=Promise.withResolvers<void>();
  const stopped=client.process(actor,next,async phase=>{
    if(phase==='read'){entering.resolve();await new Promise(()=>{});}
    return true;
  },guard.signal);
  const failed=assert.rejects(stopped);
  await entering.promise;
  await service.stop();
  await failed;
  assert.deepEqual(readdirSync(paths.workRoot),[]);
  const rebooted=await start();
  assert.equal((await client.status(actor,next.id,guard)).ready,true);
  await assert.rejects(client.abandon(other,next.id),has('not_found'));
  await client.abandon(actor,next.id);
  await assert.rejects(client.status(actor,next.id,guard),has('gone'));
  assert.deepEqual(readdirSync(paths.pending),[]);
  await rebooted.stop();
});

test('启动拒绝重叠目录及冒名文件，防重复进程，强杀重启，协议上限和超时',{timeout:22_000},async t=>{
  const {root,paths,service,start,client,stage}=await fixture(t);
  await assert.rejects(startVideoDaemon(paths),has('busy'));
  await assert.rejects(startVideoDaemon({...paths,workRoot:paths.pending}));
  const alias=join(root,'alias');
  symlinkSync(paths.pending,alias);
  await assert.rejects(startVideoDaemon({...paths,pending:alias}));
  const first=await stage(Buffer.from('synthetic'));
  const bad=connect(paths.socketPath);
  bad.on('error',()=>{});
  const closed=once(bad,'close').catch(()=>{});
  bad.write(Buffer.from([0xff,0xff]));
  await closed;
  await assert.rejects(client.status(actor,first.id,{...guard,verify:()=>new Promise(()=>{})}));
  assert.deepEqual(readdirSync(paths.pending),[]);
  await service.stop('SIGKILL');
  const restarted=await start();
  assert.equal((await client.status(actor,first.id,guard)).ready,true);
  chmodSync(paths.socketPath,0o666);
  await assert.rejects(client.status(actor,first.id,guard),has('storage'));
  await restarted.stop();
  if(existsSync(paths.socketPath))unlinkSync(paths.socketPath);
  writeFileSync(paths.socketPath,'synthetic');
  await assert.rejects(startVideoDaemon(paths));
  assert.equal(readFileSync(paths.socketPath,'utf8'),'synthetic');
});

test('末次授权同时关闭连接、撤销与迟到授权均不交接',{timeout:32_000},async t=>{
  const {paths,service,client,sample,stage}=await fixture(t);
  const data=sample();
  const ticket=await stage(data);
  const socket=connect(paths.socketPath);
  const peer=channel(socket,false);
  const closed=once(socket,'close');
  peer.send({op:'process',actor,ticket});
  for(const phase of ['claim','read','deliver']){
    const {msg}=await peer.read();
    assert.equal(msg.phase,phase);
    peer.send({nonce:msg.nonce,ok:true});
    if(phase==='deliver')socket.end();
  }
  await closed;
  await wait(150);
  assert.deepEqual(readdirSync(paths.pending),[]);
  const next=await stage(data);
  await assert.rejects(client.process(actor,next,async phase=>{
    if(phase==='deliver')await client.abandon(actor,next.id);
    return true;
  },guard.signal),has('gone'));
  assert.deepEqual(readdirSync(paths.pending),[]);
  const late=await stage(data);
  const release=Promise.withResolvers<boolean>();
  let canceled=false;
  await assert.rejects(client.process(actor,late,async (phase,signal)=>{
    if(phase!=='deliver')return true;
    signal.addEventListener('abort',()=>{canceled=true;},{once:true});
    return release.promise;
  },guard.signal));
  release.resolve(true);
  await wait(100);
  assert.equal(canceled,true);
  assert.deepEqual(readdirSync(paths.pending),[]);
  await service.stop();
});

test('只清理已超过十分钟且可归属的临时件，保留新件、链接、异常项和待交接目录',{timeout:12_000},async t=>{
  const {root,paths,service}=await fixture(t);
  await service.stop();
  const now=Date.now(),old=new Date(now-610_000);
  function stage(name:string,files:string[]=['movie']){
    const path=join(paths.pending,name);
    mkdirSync(path,{mode:0o700});
    for(const file of files){
      const item=join(path,file);
      writeFileSync(item,'synthetic',{mode:0o600});
      utimesSync(item,old,old);
    }
    utimesSync(path,old,old);
    return path;
  }
  const safe=[
    stage('.making-aBc123',[]),stage('.making-aBc124'),stage('.making-aBc125',['movie','poster']),
    stage('.making-aBc126',['movie','poster','receipt'])
  ];
  const recent=stage('.making-Recent');
  const threshold=new Date(now-600_000);
  utimesSync(recent,threshold,threshold);
  const freshFile=stage('.making-NewKid');
  utimesSync(join(freshFile,'movie'),new Date(now),new Date(now));
  const external=join(root,'unchanged');
  writeFileSync(external,'original',{mode:0o600});
  utimesSync(external,old,old);
  const hard=stage('.making-Link01',[]);
  linkSync(external,join(hard,'movie'));
  const sym=stage('.making-Link02',[]);
  symlinkSync(external,join(sym,'movie'));
  for(const dir of [hard,sym])utimesSync(dir,old,old);
  const unrelated=stage('unrelated');
  const alias=join(paths.pending,'.making-Link03');
  symlinkSync(unrelated,alias);
  const broad=stage('.making-Access');
  chmodSync(join(broad,'movie'),0o644);
  const reserved=[hard,sym,unrelated,alias,broad,stage(randomUUID()),stage('.making-moreThan6'),
    stage('.making-OddSet',['poster']),stage('.making-Others',['movie','unknown'])];
  t.mock.timers.enable({apis:['Date','setInterval'],now});
  const worker=await startVideoDaemon(paths);
  try{
    for(const dir of safe)assert.equal(existsSync(dir),false);
    for(const dir of [recent,freshFile,...reserved])assert.ok(existsSync(dir));
    t.mock.timers.tick(14*60_000);
    assert.ok(existsSync(recent)&&existsSync(freshFile));
    t.mock.timers.tick(60_000);
    assert.ok(!existsSync(recent)&&!existsSync(freshFile));
    for(const dir of reserved)assert.ok(existsSync(dir));
    assert.equal(readFileSync(external,'utf8'),'original');
    assert.equal(readFileSync(join(unrelated,'movie'),'utf8'),'synthetic');
  }finally{await worker.close();}
});
