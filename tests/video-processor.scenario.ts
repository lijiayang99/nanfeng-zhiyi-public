import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {once} from 'node:events';
import {openVideoProcessor,type ClipJob,type ProcessedClip} from '../apps/server/video/processor.ts';
import {uploadLimits} from '../apps/server/video/uploads.ts';

const actor={id:'a',digest:'8'.repeat(64)};
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const has=(code:string)=>(error:unknown)=>error instanceof Error && error.message===code;
const allow=async()=>true;
function setup(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'nf-process-'));
  const paths={stateDirectory:join(root,'state'),stagingDirectory:join(root,'uploads'),workRoot:join(root,'work')};
  for(const dir of Object.values(paths))mkdirSync(dir,{mode:0o700});
  const app=openVideoProcessor(paths);
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true});});
  function clip(large=false){
    const input=join(root,'input.mp4');
    const result=spawnSync('/usr/bin/ffmpeg',['-nostdin','-y','-v','error','-f','lavfi','-i',
      'testsrc2=size='+(large?'1280x720:r=24:d=10':'640x360:r=24:d=6'),'-f','lavfi','-i',
      'sine=frequency=440:sample_rate=44100:duration='+(large?'10':'6'),
      '-c:v','libx264','-preset','ultrafast','-threads','1','-c:a','aac',input],
      {cwd:root,timeout:15000,env:{PATH:'/usr/bin',HOME:root,TMPDIR:root,OPENBLAS_NUM_THREADS:'1'}});
    assert.equal(result.status,0);
    return readFileSync(input);
  }
  function stage(bytes:Buffer){
    const {id}=app.uploads.begin(actor,{requestId:randomUUID(),bytes:bytes.length,sha256:sha(bytes)});
    let offset=0;
    while(offset<bytes.length){
      const part=bytes.subarray(offset,offset+uploadLimits.chunk);
      offset=app.uploads.append(actor,id,offset,part,sha(part)).offset;
    }
    return id;
  }
  return {root,app,stage,clip,paths};
}

test('分片到单件转码与封面，读取与交付均核验，重入拒绝，交付后清零',async t=>{
  const {app,paths,stage,clip}=setup(t);
  const input=clip();
  assert.ok(input.length>uploadLimits.chunk);
  const id=stage(input);
  const phases:string[]=[];
  let copy:ProcessedClip|undefined;
  const job:ClipJob={
    authorized:async phase=>{phases.push(phase);return true;},
    accept:result=>{
      assert.equal(result.width,640);assert.equal(result.height,360);
      assert.equal(result.hasAudio,true);
      assert.ok(result.durationMs>=6000 && result.durationMs<6100);
      assert.equal(result.video.toString('ascii',4,8),'ftyp');
      assert.equal(result.cover.readUInt16BE(0),0xffd8);
      copy=result;return true;
    },
  };
  const first=app.process(actor,id,job);
  await assert.rejects(app.process(actor,id,job),has('busy'));
  await first;
  assert.deepEqual(phases,['claim','read','deliver']);
  assert.ok(copy?.video.every(n=>!n) && copy.cover.every(n=>!n));
  assert.deepEqual(readdirSync(paths.workRoot),[]);
  await assert.rejects(app.process(actor,id,job),has('gone'));
});

test('核验到读取、交付之间撤销，身份失效，取消和超时均不能交付',async t=>{
  const {app,paths,stage,clip}=setup(t);
  const bytes=clip();
  let delivered=0;
  const accept=()=>{delivered++;return true as const;};
  for(const phase of ['read','deliver']){
    const id=stage(bytes);
    await assert.rejects(app.process(actor,id,{
      authorized:async at=>{if(at===phase)app.uploads.abandon(actor,id);return true;},accept,
    }),has('gone'));
  }
  const id=stage(bytes);
  await assert.rejects(app.process(actor,id,{authorized:async at=>at!=='deliver',accept}),has('unauthorized'));
  await assert.rejects(app.process(actor,id,{authorized:()=>new Promise(()=>{}),accept,timeoutMs:40}),has('timeout'));
  await assert.rejects(app.process(actor,id,{authorized:allow,accept,timeoutMs:90}),has('timeout'));
  const controller=new AbortController();
  const running=app.process(actor,id,{authorized:allow,signal:controller.signal,accept});
  await wait(140);controller.abort();
  await assert.rejects(running,has('canceled'));
  assert.throws(()=>app.uploads.status(actor,id),has('gone'));
  assert.equal(delivered,0);
  assert.deepEqual(readdirSync(paths.workRoot),[]);
});

test('工作区只清理旧合成遗留目录，拒绝状态或暂存目录内的工作区与链接',async t=>{
  const {app,paths,root}=setup(t);
  await app.close();
  const old=new Date(Date.now()-72*3600_000);
  for(const name of ['nf-clip-aB3456','nf-clip-000000','nf-clip-zzzzzz','unrelated']){
    const dir=join(paths.workRoot,name);
    mkdirSync(dir,{mode:0o700});
    const file=join(dir,name.endsWith('000000')?'untouched':'source.mp4');
    writeFileSync(file,'synthetic');
    if(!name.endsWith('zzzzzz')){utimesSync(file,old,old);utimesSync(dir,old,old);}
  }
  const link=join(paths.workRoot,'nf-clip-123456');
  symlinkSync(paths.stateDirectory,link);
  const reopened=openVideoProcessor(paths);await reopened.close();
  assert.deepEqual(readdirSync(paths.workRoot).sort(),['nf-clip-000000','nf-clip-123456','nf-clip-zzzzzz','unrelated']);
  const other=join(paths.stateDirectory,'other');
  mkdirSync(other,{mode:0o700});
  for(const workRoot of [paths.stateDirectory,paths.stagingDirectory,link,other,root])
    assert.throws(()=>openVideoProcessor({...paths,workRoot}),has('worker'));
});

function children(pid:number){
  try{
    return readFileSync('/proc/'+pid+'/task/'+pid+'/children','utf8').trim()
      .split(/\s+/).map(Number).filter(pid=>pid>1);
  }catch{return [];}
}
function info(pid:number){
  try{
    const data=readFileSync('/proc/'+pid+'/status','utf8');
    return {name:/^Name:\s+(\S+)/m.exec(data)?.[1],parent:Number(/^PPid:\s+(\d+)/m.exec(data)?.[1]),
      alive:!/^State:\s+[XZ]/m.test(data),rss:Number(/^VmRSS:\s+(\d+)/m.exec(data)?.[1]??0)};
  }catch{return undefined;}
}
for(const mode of ['ok','parent','worker','abandon'] as const){
  test('独立工作进程与编码器生命周期 '+mode,{timeout:45_000},async t=>{
    const {app,paths,root,clip,stage}=setup(t);
    const source=clip(true),id=stage(source);
    const marker=join(root,'accepted'),result=join(root,'result');
    const compiled=import.meta.url.endsWith('.js');
    const location=new URL('../apps/server/video/processor.'+(compiled?'js':'ts'),import.meta.url).href;
    const program=`
      import {openVideoProcessor} from ${JSON.stringify(location)};
      import {writeFileSync} from 'node:fs';
      const p=openVideoProcessor(${JSON.stringify(paths)});
      try{
        await p.process(${JSON.stringify(actor)},${JSON.stringify(id)},{
          authorized:async()=>true,
          accept(media){writeFileSync(${JSON.stringify(marker)},String(media.video.length));return true;}
        });
        writeFileSync(${JSON.stringify(result)},'ok');
      }catch(error){writeFileSync(${JSON.stringify(result)},error.code??'unexpected');}
      finally{await p.close();}`;
    const supervisor=spawn(process.execPath,[...(compiled?['--jitless']:[]),'--max-old-space-size=48','--max-semi-space-size=1','--input-type=module','-e',program],
      {env:{HOME:root,TMPDIR:root,PATH:'/usr/bin',MALLOC_ARENA_MAX:'2'},stdio:'ignore'});
    t.after(()=>{if(supervisor.exitCode===null&&supervisor.signalCode===null)supervisor.kill('SIGKILL');});
    const pid=supervisor.pid!;
    const closed=once(supervisor,'close');
    const start=performance.now();
    let max=0,maxParent=0,maxChild=0,maxCodec=0,worker=0,codec=0;
    const descendants=new Set<number>();
    const names=new Set<string>();
    while(supervisor.exitCode===null && supervisor.signalCode===null && performance.now()-start<31000){
      const parent=info(pid);
      for(const child of children(pid)){
        const node=info(child);
        names.add(node?.name??'none');
        if(node?.parent!==pid || !node.alive || !['node','MainThread'].includes(node.name??''))continue;
        descendants.add(child);
        for(const proc of children(child)){
          const ff=info(proc);
          if(ff?.parent!==child || !ff.alive || !['ffmpeg','ffprobe'].includes(ff.name??''))continue;
          descendants.add(proc);
          max=Math.max(max,(parent?.rss??0)+node.rss+ff.rss);
          maxParent=Math.max(maxParent,parent?.rss??0);maxChild=Math.max(maxChild,node.rss);maxCodec=Math.max(maxCodec,ff.rss);
          if(!codec && ff.name==='ffmpeg'){
            worker=child;codec=proc;
            if(mode==='parent')supervisor.kill('SIGKILL');
            if(mode==='worker')process.kill(worker,'SIGKILL');
            if(mode==='abandon')app.uploads.abandon(actor,id);
          }
        }
      }
      await wait(6);
    }
    if(supervisor.exitCode===null && supervisor.signalCode===null){supervisor.kill('SIGKILL');assert.fail('supervisor timeout');}
    const [exit,signal]=await closed;
    if(!worker)t.diagnostic(JSON.stringify({exit,signal,names:[...names],result:existsSync(result)?readFileSync(result,'utf8'):'none'}));
    assert.ok(worker && codec,'must reach encoder');
    for(let i=0;i<100 && [...descendants].some(p=>info(p)?.alive);i++)await wait(20);
    assert.equal([...descendants].filter(p=>info(p)?.alive).length,0);
    assert.deepEqual(readdirSync(paths.workRoot),[]);
    assert.equal(existsSync(marker),mode==='ok');
    if(mode==='parent'){
      assert.equal(signal,'SIGKILL');
      assert.throws(()=>app.uploads.claim(actor,id),has('busy'));
      const {openVideoUploads}=await import('../apps/server/video/uploads.ts');
      const restarted=openVideoUploads({...paths,now:()=>Date.now()+uploadLimits.leaseMs+1});
      try{
        const retry=restarted.claim(actor,id);
        assert.equal(sha(retry.bytes),sha(source));
        retry.bytes.fill(0);
        restarted.settle(actor,id,retry.lease,'rejected');
      }finally{restarted.close();}
    }else{
      assert.equal(exit,0);
      assert.equal(readFileSync(result,'utf8'),mode==='abandon'?'gone':mode==='ok'?'ok':'worker');
      if(mode==='worker')assert.ok(app.uploads.status(actor,id).ready);
      if(mode==='ok')t.diagnostic(JSON.stringify({sourceBytes:source.length,videoBytes:Number(readFileSync(marker,'utf8')),
        elapsedMs:Math.round(performance.now()-start),sampledRssKiB:{total:max,supervisor:maxParent,worker:maxChild,codec:maxCodec}}));
    }
  });
}

test('关闭调度进程保留可续原件，重开后交付前取消不可接受，坏输入不交付',async t=>{
  const {app,paths,clip,stage}=setup(t);
  let delivered=0;
  const accept=()=>{delivered++;return true as const;};
  await assert.rejects(app.process(actor,stage(Buffer.alloc(48)),{authorized:allow,accept}),has('invalid'));
  const id=stage(clip());
  const stopped=assert.rejects(app.process(actor,id,{authorized:allow,accept}),has('worker'));
  await wait(70);
  await app.close();await stopped;
  const next=openVideoProcessor(paths);
  try{
    assert.equal(next.uploads.status(actor,id).ready,true);
    const controller=new AbortController();
    await assert.rejects(next.process(actor,id,{accept,signal:controller.signal,
      authorized:async phase=>{if(phase==='deliver')controller.abort();return true;}}),has('canceled'));
    assert.equal(delivered,0);
    assert.throws(()=>next.uploads.status(actor,id),has('gone'));
    assert.deepEqual(readdirSync(paths.workRoot),[]);
  }finally{await next.close();}
});
