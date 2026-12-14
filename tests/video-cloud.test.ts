import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import fs,{chmodSync,linkSync,mkdirSync,mkdtempSync,renameSync,rmSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Hub} from '../apps/server/realtime.ts';
import type {Store} from '../apps/server/store.ts';
import {RequestError,type AuthenticatedRequest} from '../apps/server/routes/shared.ts';
import {cloudDelivery} from '../apps/server/video/cloud-delivery.ts';
import {acceptClip} from '../apps/server/video/receipt.ts';
import {videoRoutes,type DeliveryOptions} from '../apps/server/video/send.ts';
import {videoUploadScope} from '../apps/server/video/upload-route.ts';

const marker='nanfeng-clips-v1\n';
async function fixture(t:TestContext){
  const base=mkdtempSync(join(tmpdir(),'vg-'));
  const dir=(name:string)=>{
    const path=join(base,name);
    mkdirSync(path,{mode:0o700});
    return path;
  };
  const runtime=dir('r'),sockets=dir('c'),state=dir('d'),pending=dir('p'),media=dir('d/media');
  const call=join(runtime,'call.active'),switching=join(base,'switching');
  const ready=join(sockets,'ready'),socket=join(sockets,'v'),meminfo=join(base,'meminfo');
  const server=createServer(client=>client.destroy());
  t.after(()=>{server.close();rmSync(base,{recursive:true,force:true});});
  server.listen(socket);
  await once(server,'listening');
  chmodSync(socket,0o600);
  function writeReady(content=marker){writeFileSync(ready,content,{mode:0o600});}
  function memory(kib:number){
    writeFileSync(meminfo,'MemTotal:     1000000 kB\nMemAvailable:   '+kib+' kB\nMemFree:    0 kB\n');
  }
  memory(260*1024);
  writeReady();

  // Intercept every production path. The test reads no real status or system files.
  const aliases=new Map([
    ['/run/nanfeng-clips/ipc',sockets],['/run/nanfeng-clips/ipc/video.sock',socket],
    ['/run/nanfeng-clips/ipc/ready',ready],['/run/nanfeng-switching',switching],
    ['/var/lib/nanfeng-clips/pending',pending],['/var/lib/nanfeng',state],
    ['/var/lib/nanfeng/media',media],['/proc/meminfo',meminfo],
  ]);
  const map=(path:string)=>aliases.get(path)??path;
  const stat=fs.lstatSync,real=fs.realpathSync,open=fs.openSync,space=fs.statfsSync;
  const fault={oldProcessor:false,badOwner:'',otherDevice:false,noSpace:false,failRead:false};
  t.mock.method(fs,'lstatSync',(path:string,options?:{throwIfNoEntry?:boolean})=>{
    const info=stat(map(path),options);
    if(info&&map(path)===fault.badOwner)info.uid++;
    if(info&&fault.otherDevice&&map(path)===pending)info.dev++;
    return info;
  });
  t.mock.method(fs,'realpathSync',(path:string)=>{
    if(path==='/opt/nanfeng/clips/current')return fault.oldProcessor?
      '/opt/nanfeng/clips/releases/other-example-build':
      '/opt/nanfeng/clips/releases/example-build-disabled';
    const resolved=real(map(path));
    return resolved===map(path)?path:resolved;
  });
  t.mock.method(fs,'openSync',(path:string,flags:number,mode?:number)=>{
    if(fault.failRead&&path==='/proc/meminfo')throw Error('synthetic read failure');
    return open(map(path),flags,mode);
  });
  t.mock.method(fs,'statfsSync',(path:string)=>{
    if(map(path)!==pending)return space(path);
    return {bavail:fault.noSpace?1:2**20,bsize:4096};
  });
  function options(){
    const delivery=cloudDelivery(runtime);
    assert.ok(delivery?.canConvert);
    return delivery;
  }
  return {base,runtime,sockets,socket,state,media,pending,call,switching,ready,meminfo,memory,writeReady,fault,options};
}

test('仅接入同属主私有套接字、同设备待交接目录与精确就绪标记，异常只关闭短片',async t=>{
  const f=await fixture(t);
  const disabled=()=>assert.equal(cloudDelivery(f.runtime),undefined);
  assert.equal(f.options().pending,'/var/lib/nanfeng-clips/pending');
  const current=f.options();
  f.fault.oldProcessor=true;
  disabled();
  assert.equal(current.canConvert?.(),false);
  f.fault.oldProcessor=false;
  for(const path of [f.socket,f.pending,f.ready,f.sockets]){
    f.fault.badOwner=path;
    disabled();
  }
  f.fault.badOwner='';
  f.fault.otherDevice=true; disabled(); f.fault.otherDevice=false;
  for(const path of [f.runtime,f.sockets,f.socket,f.ready,f.state,f.media,f.pending]){
    chmodSync(path,0o755);
    disabled();
    chmodSync(path,[f.ready,f.socket].includes(path)?0o600:0o700);
  }
  const alias=join(f.base,'alias');
  for(const path of [f.ready,f.pending,f.socket]){
    renameSync(path,alias);symlinkSync(alias,path);disabled();
    unlinkSync(path);renameSync(alias,path);
  }
  linkSync(f.ready,alias);disabled();unlinkSync(alias);
  for(const content of ['',marker.trim(),marker+'\n',marker.replace('v1','v2')]){
    f.writeReady(content);disabled();
  }
  unlinkSync(f.ready);disabled();f.writeReady();
  assert.ok(f.options().canConvert?.());
  unlinkSync(f.socket);writeFileSync(f.socket,'',{mode:0o600});disabled();
});

test('内存以 kB 精确分级，异常数值、磁盘不足、通话或切换均拒绝',async t=>{
  const f=await fixture(t);
  const check=f.options().canConvert!;
  for(const [kib,start,running] of [
    [260*1024,true,true],[260*1024-1,false,true],[110*1024,false,true],[110*1024-1,false,false],
  ] as const){
    f.memory(kib);assert.equal(check(),start);assert.equal(check('running'),running);
  }
  for(const bad of ['MemFree: 500000 kB','MemAvailable: -1 kB','MemAvailable: 300000 MB',
      'MemAvailable: 999999999999999999999999 kB','MemAvailable: 300000 kB\nMemAvailable: 42 kB']){
    writeFileSync(f.meminfo,bad);assert.equal(check('running'),false);
  }
  f.memory(300*1024);
  for(const key of ['failRead','noSpace'] as const){
    f.fault[key]=true;assert.equal(check(),false);assert.equal(check('running'),false);f.fault[key]=false;
  }
  writeFileSync(f.call,'');assert.equal(check(),false);unlinkSync(f.call);
  symlinkSync('not-a-file',f.call);assert.equal(check('running'),false);unlinkSync(f.call);
  mkdirSync(f.switching);assert.equal(check(),false);rmSync(f.switching,{recursive:true});
  assert.equal(check(),true);
  unlinkSync(f.ready);assert.equal(check('running'),false);
});

type Process=DeliveryOptions['daemon']['process'];
async function routes(t:TestContext){
  const f=await fixture(t), ticket={id:randomUUID(),requestId:randomUUID()};
  let sent=false,jobs=0;
  const gate=f.options();
  const db={
    async videoDecision(_actor:string,_ticket:unknown,op:{kind:string;promote():Promise<void>}){
      if(op.kind==='publish'){await op.promote();sent=true;return {state:'inserted',seq:1};}
      return sent?{state:'existing',seq:1}:{state:'waiting'};
    },
    async publishedVideo(){return {seq:1,clip:{id:ticket.id}};},
    push:{notify:async()=>{}},
  } as unknown as Store;
  let statusCheck=()=>{};
  let task:Process=async()=>{throw Error('unexpected conversion');};
  const daemon={...gate.daemon,
    async status(_actor,_id,guard){
      statusCheck();
      await guard.verify();
      return {id:ticket.id,offset:2,bytes:2,expiresAt:Date.now()+10000,ready:true};
    },
    async process(...args){jobs++;await task(...args);}
  } satisfies DeliveryOptions['daemon'];
  const app=videoRoutes(db,{broadcast(){}} as unknown as Hub,f.media,{...gate,pending:f.pending,daemon});
  t.after(()=>app.close());
  const send=()=>{
    const pathname='/api/room/video-uploads/'+ticket.id+'/send';
    const req=Object.assign(new EventEmitter(),{headers:{'x-nf-member':'a','x-nf-video-request-id':ticket.requestId,
      'x-nf-video-scope':videoUploadScope('demo','a')}});
    const res=Object.assign(new EventEmitter(),{destroyed:false,writeHead(){},end(){}});
    return app.route({req,res,method:'POST',url:new URL(pathname,'https://test.invalid'),
      pathname,token:'demo',digest:'a'.repeat(64),session:{id:'a'}} as unknown as AuthenticatedRequest);
  };
  return {...f,sent:()=>sent,jobs:()=>jobs,send,status:(cb:()=>void)=>{statusCheck=cb;},task:(cb:Process)=>{task=cb;}};
}
const busy=(err:unknown)=>err instanceof RequestError&&err.status===503&&err.code==='busy';

test('正常转换使用内存后不重复套用启动门槛，低于 260 MiB 时不启动',async t=>{
  const f=await routes(t);
  f.memory(200*1024);
  await assert.rejects(f.send(),busy);
  assert.equal(f.jobs(),0);
  f.memory(260*1024);
  f.task(async(actor,ticket,authorize,signal)=>{
    assert.equal(await authorize('claim',signal),true);
    f.memory(110*1024);
    await delay(350);
    assert.equal(signal.aborted,false);
    for(const phase of ['read','deliver'] as const)assert.equal(await authorize(phase,signal),true);
    acceptClip(f.pending,f.state,actor.digest,ticket,{width:360,height:640,durationMs:1000,hasAudio:false,
      video:Buffer.from('synthetic'),cover:Buffer.from('cover')});
  });
  assert.equal(await f.send(),true);
  assert.equal(f.sent(),true);
});

test('转码中通话、切换、内存不足或就绪失效均及时停止，异常不入库',{timeout:7000},async t=>{
  const f=await routes(t);
  for(const cause of ['call','switch','memory','ready','error']){
    let stopped=false;
    f.task(async(_actor,_ticket,authorize,signal)=>{
      assert.ok(await authorize('claim',signal));
      if(cause==='call')writeFileSync(f.call,'');
      if(cause==='switch')mkdirSync(f.switching);
      if(cause==='memory')f.memory(110*1024-1);
      if(cause==='ready')unlinkSync(f.ready);
      if(cause==='error')f.fault.failRead=true;
      await once(signal,'abort');
      stopped=signal.aborted;
    });
    await assert.rejects(f.send(),busy);
    assert.equal(stopped,true);
    assert.equal(f.sent(),false);
    rmSync(f.call,{force:true});rmSync(f.switching,{force:true,recursive:true});
    f.memory(260*1024);f.writeReady();f.fault.failRead=false;
  }
});

test('等待状态回执时发生通话返回忙，末次授权后通话只保留回执，恢复可直接交接',async t=>{
  const f=await routes(t);
  f.status(()=>writeFileSync(f.call,''));
  await assert.rejects(f.send(),busy);
  assert.equal(f.jobs(),0);
  unlinkSync(f.call);
  f.status(()=>{});
  f.task(async(actor,ticket,authorize,signal)=>{
    for(const phase of ['claim','read','deliver'] as const)assert.ok(await authorize(phase,signal));
    acceptClip(f.pending,f.state,actor.digest,ticket,{width:360,height:640,durationMs:1000,hasAudio:false,
      video:Buffer.from('synthetic'),cover:Buffer.from('cover')});
    writeFileSync(f.call,'');
  });
  await assert.rejects(f.send(),busy);
  assert.equal(f.sent(),false);
  assert.equal(f.jobs(),1);
  await assert.rejects(f.send(),busy);
  unlinkSync(f.call);
  f.memory(120*1024);
  assert.equal(await f.send(),true);
  assert.equal(f.jobs(),1);
  assert.equal(f.sent(),true);
});
