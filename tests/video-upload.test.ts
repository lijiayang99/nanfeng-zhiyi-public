import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { chmodSync, cpSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { openVideoUploads, UploadFault, uploadLimits as L } from '../apps/server/video/uploads.ts';

const a={id:'a',digest:'a'.repeat(64)},b={id:'b',digest:'b'.repeat(64)},other={...a,digest:'c'.repeat(64)};
const sha=(input:Buffer)=>createHash('sha256').update(input).digest('hex');
const start=(input:Buffer)=>({requestId:randomUUID(),bytes:input.length,sha256:sha(input)});
const fault=(code:UploadFault['code'],offset?:number)=>(error:unknown)=>{
  assert.ok(error instanceof UploadFault);
  assert.equal(error.code,code);
  assert.equal(error.message,code);
  assert.equal(error.offset,offset);
  return true;
};
function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'nf-video-upload-'));
  const stateDirectory=join(root,'state'),stagingDirectory=join(root,'private');
  for(const folder of [stateDirectory,stagingDirectory])mkdirSync(folder,{mode:0o700});
  let clock=1000;
  const options={stateDirectory,stagingDirectory,now:()=>clock};
  let store=openVideoUploads(options);
  const file=join(stagingDirectory,'staging.sqlite');
  t.after(()=>{try{store.close();}finally{rmSync(root,{recursive:true,force:true});}});
  return {root,options,file,get store(){return store;},advance(ms:number){clock+=ms;},
    reopen(){store.close();store=openVideoUploads(options);return store;}};
}

test('分片严格校验长度、摘要与偏移，回执丢失后跨重启幂等，重发相同片不续期',t=>{
  const f=fixture(t),v=f.store;
  const first=Buffer.alloc(L.chunk,5),tail=Buffer.from('合成尾片'),src=Buffer.concat([first,tail]);
  const spec=start(src),p=v.begin(a,spec);
  assert.deepEqual(v.begin(a,spec),p);
  assert.deepEqual(Object.keys(p).sort(),['bytes','expiresAt','id','offset','ready']);
  assert.throws(()=>v.begin(a,{...spec,bytes:3}),fault('conflict',0));
  assert.throws(()=>v.claim(a,p.id),fault('conflict',0));
  assert.throws(()=>v.append(a,p.id,L.chunk,tail,sha(tail)),fault('conflict',0));
  assert.throws(()=>v.append(a,p.id,0,tail,sha(tail)),fault('invalid',0));
  assert.throws(()=>v.append(a,p.id,1,first,sha(first)),fault('invalid',0));
  assert.throws(()=>v.append(a,p.id,0,first,sha(tail)),fault('checksum',0));
  assert.throws(()=>v.append(a,p.id,0,Buffer.from(new SharedArrayBuffer(L.chunk)),sha(first)),fault('invalid',0));
  f.advance(12);
  const sent=v.append(a,p.id,0,first,sha(first));
  assert.equal(sent.offset,L.chunk);
  assert.equal(sent.expiresAt,p.expiresAt+12);
  f.advance(50);
  const after=f.reopen();
  assert.deepEqual(after.begin(a,spec),sent);
  assert.deepEqual(after.append(a,p.id,0,first,sha(first)),sent);
  first[0]=33;
  assert.throws(()=>after.append(a,p.id,0,first,sha(first)),fault('conflict',L.chunk));
  const wrong=Buffer.alloc(tail.length);
  assert.throws(()=>after.append(a,p.id,L.chunk,wrong,sha(wrong)),fault('checksum',L.chunk));
  assert.deepEqual(after.status(a,p.id),sent);
  const done=after.append(a,p.id,L.chunk,tail,sha(tail));
  assert.equal(done.ready,true);
  assert.equal(done.offset,src.length);
  assert.deepEqual(after.append(a,p.id,L.chunk,tail,sha(tail)),done);
  assert.deepEqual(after.claim(a,p.id).bytes,src);
});

test('本人、登录会话和服务端编号三者绑定，无身份、伪造字段、超长和其他身份不泄露偏移',t=>{
  const v=fixture(t).store,part=Buffer.from('private'),spec=start(part),{id}=v.begin(a,spec);
  for(const bad of [{...spec,bytes:0},{...spec,bytes:1.3},{...spec,bytes:L.input+1},
    {...spec,requestId:'../db'},{...spec,sha256:'test'},{...spec,member:'b'}])
    assert.throws(()=>v.begin(a,bad),fault('invalid'));
  assert.throws(()=>v.status({...a,id:'x'},id),fault('unauthorized'));
  assert.throws(()=>v.begin({...a,digest:''},spec),fault('unauthorized'));
  assert.throws(()=>v.status(a,'../../db'),fault('invalid'));
  const same=v.begin(b,spec);
  assert.notEqual(same.id,id);
  for(const actor of [b,other,{...a,id:b.id}]){
    assert.throws(()=>v.status(actor,id),fault('not_found'));
    assert.throws(()=>v.abandon(actor,id),fault('not_found'));
    assert.throws(()=>v.append(actor,id,0,part,sha(part)),fault('not_found'));
    assert.throws(()=>v.claim(actor,id),fault('not_found'));
  }
  assert.equal(v.status(a,id).offset,0);
  v.abandon(a,id);
  v.abandon(a,id);
  assert.throws(()=>v.begin(a,spec),fault('gone'));
  assert.throws(()=>v.append(a,id,0,part,sha(part)),fault('gone'));
  assert.deepEqual(v.status(b,same.id),same);
});

test('按整件预留并计入同身份所有登录，超额、低余量和过期重启',t=>{
  const f=fixture(t),v=f.store;
  const spec=(bytes=L.input)=>({...start(Buffer.of(1)),bytes});
  const big=spec(),p=v.begin(a,big);
  v.begin(other,spec());
  assert.throws(()=>v.begin(a,spec(1)),fault('capacity'));
  v.begin(b,spec());
  assert.throws(()=>v.begin(b,spec(1)),fault('capacity'));
  const mock=t.mock.method(fs,'statfsSync',()=>({bsize:1,bavail:L.diskReserve+L.scratchAllowance-1}));
  syncBuiltinESMExports();
  try{
    const part=Buffer.alloc(L.chunk);
    assert.throws(()=>v.append(a,p.id,0,part,sha(part)),fault('capacity'));
    assert.equal(v.status(a,p.id).offset,0);
    v.abandon(a,p.id);
    assert.throws(()=>v.begin(a,spec(1)),fault('capacity'));
  }finally{mock.mock.restore();syncBuiltinESMExports();}
  const pending=Buffer.alloc(L.chunk,76),input=spec();
  const second=v.begin(a,input);
  v.append(a,second.id,0,pending,sha(pending));
  f.advance(L.idleMs);
  const after=f.reopen();
  assert.throws(()=>after.status(a,second.id),fault('gone'));
  assert.throws(()=>after.begin(a,input),fault('gone'));
  assert.ok(statSync(f.file).size<128*1024);
  after.begin(a,spec());
  after.begin(a,spec());
  f.advance(L.lifetimeMs);
  after.sweep();
  assert.throws(()=>after.status(a,second.id),fault('not_found'));
});

test('转码只领一个，旧租约不能提交，取消和拒收回收原件，损坏内容拒绝交接',t=>{
  const f=fixture(t),v=f.store,part=Buffer.from('synthetic-clip');
  const ids=[a,b].map(owner=>{
    const {id}=v.begin(owner,start(part));
    v.append(owner,id,0,part,sha(part));
    return id;
  });
  const [x,y]=ids;
  const job=v.claim(a,x);
  assert.deepEqual(job.bytes,part);
  job.bytes.fill(0);
  const after=f.reopen();
  assert.throws(()=>after.claim(a,x),fault('busy'));
  assert.throws(()=>after.claim(b,y),fault('busy'));
  assert.throws(()=>after.validate(other,x,job.lease),fault('not_found'));
  f.advance(L.leaseMs);
  const renewed=after.claim(a,x);
  assert.notEqual(renewed.lease,job.lease);
  assert.deepEqual(renewed.bytes,part);
  assert.throws(()=>after.settle(a,x,job.lease,'consumed'),fault('conflict'));
  after.validate(a,x,renewed.lease);
  after.settle(a,x,renewed.lease,'retry');
  const next=after.claim(b,y);
  after.abandon(b,y);
  assert.throws(()=>after.validate(b,y,next.lease),fault('gone'));
  assert.throws(()=>after.settle(b,y,next.lease,'consumed'),fault('gone'));
  assert.throws(()=>after.claim(a,x),fault('busy'));
  f.advance(L.leaseMs);
  const corrupt=new DatabaseSync(f.file);
  try{corrupt.prepare('UPDATE pieces SET data=zeroblob(length(data)) WHERE id=?').run(x);}finally{corrupt.close();}
  assert.throws(()=>after.claim(a,x),fault('checksum',part.length));
  after.abandon(a,x);
  for(const outcome of ['consumed','rejected'] as const){
    const input=start(part),{id}=after.begin(a,input);
    after.append(a,id,0,part,sha(part));
    const ready=after.claim(a,id);
    after.settle(a,id,ready.lease,outcome);
    assert.throws(()=>after.begin(a,input),fault('gone'));
    assert.throws(()=>after.claim(a,id),fault('gone'));
  }
  assert.equal(readFileSync(f.file).includes(part),false);
});

test('限制尝试编号占用，放弃后不允许旧创建请求复活直到清理期结束',t=>{
  const f=fixture(t),v=f.store;
  for(let n=0;n<L.attemptsPerMember;n++)v.abandon(a,v.begin(a,start(Buffer.of(1))).id);
  assert.throws(()=>v.begin(other,start(Buffer.of(2))),fault('capacity'));
  f.advance(L.lifetimeMs);
  assert.equal(v.begin(a,start(Buffer.of(3))).offset,0);
});

test('独立私有目录，拒绝路径重叠、符号链接和硬链接，冷备及逻辑快照均不含未发送原件',async t=>{
  const f=fixture(t),{stateDirectory,stagingDirectory}=f.options;
  const nested=join(stateDirectory,'.other');
  mkdirSync(nested,{mode:0o700});
  const alias=join(f.root,'alias');
  symlinkSync(stagingDirectory,alias);
  for(const d of [stateDirectory,nested,f.root,alias])
    assert.throws(()=>openVideoUploads({...f.options,stagingDirectory:d}),fault('storage'));
  chmodSync(stagingDirectory,0o755);
  assert.throws(()=>openVideoUploads(f.options),fault('storage'));
  chmodSync(stagingDirectory,0o700);
  assert.equal(statSync(f.file).mode&0o777,0o600);
  const link=join(f.root,'link');
  linkSync(f.file,link);
  assert.throws(()=>openVideoUploads(f.options),fault('storage'));
  rmSync(link);
  for(const suffix of ['-wal','-shm']){
    fs.writeFileSync(f.file+suffix,'pending',{mode:0o600});
    assert.throws(()=>openVideoUploads(f.options),fault('storage'));
    rmSync(f.file+suffix);
  }
  const part=Buffer.from('PRIVATE-STAGED-VIDEO-ONLY'),{id}=f.store.begin(a,start(part));
  f.store.append(a,id,0,part,sha(part));
  assert.ok(readFileSync(f.file).includes(part));
  assert.equal(readFileSync(f.file).includes(a.digest),false);
  const {openStore}=await import('../apps/server/store.ts');
  const store=await openStore(join(stateDirectory,'db'));
  const media=join(stateDirectory,'media'),snapshot=join(f.root,'snapshot');
  mkdirSync(media);mkdirSync(snapshot);
  try{await store.seedDemo();await store.snapshot(media,snapshot);}finally{await store.close();}
  const json=readFileSync(join(snapshot,'room.jsonl'));
  assert.equal(json.includes(id),false);
  assert.equal(json.includes(part),false);
  assert.deepEqual(readdirSync(join(snapshot,'media')),[]);
  const cold=join(f.root,'cold');
  cpSync(stateDirectory,cold,{recursive:true});
  assert.deepEqual(readdirSync(cold).sort(),['.other','db','media']);
  assert.equal(readdirSync(cold,{recursive:true}).some(name=>String(name).includes('staging.sqlite')),false);
});

test('两个独立进程并发创建及提交相同分片，进程强杀未提交尾片后仍按已确认位置续传',async t=>{
  const f=fixture(t);
  const first=Buffer.alloc(L.chunk,7),last=Buffer.of(88),spec=start(Buffer.concat([first,last]));
  const child=`
    import {openVideoUploads,uploadLimits} from './apps/server/video/uploads.ts';
    import {writeFileSync} from 'node:fs';
    const app=openVideoUploads({...${JSON.stringify(f.options)},now:()=>1000});
    const owner=${JSON.stringify(a)},p=app.begin(owner,${JSON.stringify(spec)});
    writeFileSync(process.argv[1],JSON.stringify(app.append(owner,p.id,0,Buffer.alloc(uploadLimits.chunk,7),'${sha(first)}')));
    app.close();`;
  const run=async()=>{
    const result=join(f.root,randomUUID());
    const processChild=spawn(process.execPath,['--input-type=module','-e',child,result],{stdio:'ignore'});
    const [code]=await once(processChild,'close');
    assert.equal(code,0);
    return JSON.parse(readFileSync(result,'utf8'));
  };
  const [one,two]=await Promise.all([run(),run()]);
  assert.deepEqual(one,two);
  assert.equal(one.offset,L.chunk);
  const interrupted=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(${JSON.stringify(f.file)});
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE; UPDATE uploads SET offset=offset+1; UPDATE pieces SET data=zeroblob(length(data))');
    process.kill(process.pid,'SIGKILL');`]);
  assert.equal(interrupted.signal,'SIGKILL');
  const after=f.reopen();
  assert.deepEqual(after.status(a,one.id),one);
  assert.equal(after.append(a,one.id,L.chunk,last,sha(last)).ready,true);
  assert.deepEqual(after.claim(a,one.id).bytes,Buffer.concat([first,last]));
});

test('剩余 1 毫秒或不足转码窗口时，内存领取和描述符领取都不能进入工作状态',t=>{
  const f=fixture(t),v=f.store,part=Buffer.from('pending');
  const {id}=v.begin(a,start(part));
  v.append(a,id,0,part,sha(part));
  f.advance(L.idleMs-L.minLeaseMs+1);
  assert.throws(()=>v.claim(a,id),fault('gone'));
  f.advance(L.minLeaseMs-2);
  assert.throws(()=>v.claim(a,id),fault('gone'));
  assert.throws(()=>v.claimToFd(a,id,-1),fault('gone'));
  assert.equal(v.status(a,id).ready,true);
  f.advance(1);v.sweep();
  assert.throws(()=>v.status(a,id),fault('gone'));
});
