// Independent Linux supervisor. Never instantiate in the chat request process.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants,closeSync,fstatSync,lstatSync,openSync,readdirSync,readSync,realpathSync,rmdirSync,statfsSync,unlinkSync} from 'node:fs';
import {isAbsolute,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {inspectContainer,rejectVideo,ShortVideoError,videoLimits} from './mp4.ts';
import {openVideoUploads,UploadFault,uploadLimits,type UploadIdentity} from './uploads.ts';

export type ProcessedClip={
  video:Buffer;cover:Buffer;width:number;height:number;durationMs:number;hasAudio:boolean;
};
export type ClipJob={
  signal?:AbortSignal;
  /** A lost RPC cannot establish that the sender chose to cancel. */
  retryOnDisconnect?:boolean;
  timeoutMs?:number;
  /** Trusted session check. The signal also expires the check itself. */
  authorized(phase:'claim'|'read'|'deliver',signal:AbortSignal):Promise<boolean>;
  /** Synchronous private sink. Buffers are erased immediately on return. */
  accept(result:ProcessedClip):true;
};
type Location={stateDirectory:string;stagingDirectory:string;workRoot:string};
const compiled=import.meta.url.endsWith('.js');
const worker=fileURLToPath(new URL(compiled?'./worker.js':'./worker.ts',import.meta.url));

function workspace({workRoot,stateDirectory,stagingDirectory}:Location,reserve=true){
  if(process.platform!=='linux'||!['x64','arm64'].includes(process.arch) || !isAbsolute(workRoot))rejectVideo('worker');
  const dir=resolve(workRoot);
  const info=lstatSync(dir);
  if(dir==='/' || dir!==realpathSync(dir) || !info.isDirectory() || info.uid!==process.getuid?.() || (info.mode&0o077))
    rejectVideo('worker');
  for(const other of [realpathSync(stateDirectory),realpathSync(stagingDirectory)]){
    if(dir===other || dir.startsWith(other+'/') || other.startsWith(dir+'/'))rejectVideo('worker');
  }
  const free=statfsSync(dir);
  if(reserve && free.bsize*free.bavail < uploadLimits.diskReserve+uploadLimits.scratchAllowance+40*1024**2)
    throw new UploadFault('capacity');
  return dir;
}

// Previous isolated workers used mkdtemp. Never recurse or follow links.
// Only old private folders containing the three known files are eligible.
function cleanLegacy(dir:string){
  const cutoff=Date.now()-uploadLimits.leaseMs*2;
  for(const name of readdirSync(dir)){
    if(!/^nf-clip-[A-Za-z0-9]{6}$/.test(name))continue;
    const path=resolve(dir,name);
    const stat=lstatSync(path,{throwIfNoEntry:false});
    if(!stat?.isDirectory() || stat.uid!==process.getuid?.() || (stat.mode&0o077) || stat.mtimeMs>cutoff)continue;
    const files=readdirSync(path);
    if(!files.every(file=>{
      if(!['source.mp4','clip.mp4','cover.jpg'].includes(file))return false;
      const data=lstatSync(resolve(path,file),{throwIfNoEntry:false});
      return data?.isFile() && data.uid===stat.uid && data.nlink===1 && data.mtimeMs<=cutoff;
    }))continue;
    for(const file of files)unlinkSync(resolve(path,file));
    rmdirSync(path);
  }
}

// Linux O_TMPFILE|O_EXCL. No named fallback on unsupported filesystems.
function anonymous(dir:string){
  const fd=openSync(dir,0o20200000|constants.O_RDWR|constants.O_EXCL,0o600);
  if(fstatSync(fd).nlink!==0){closeSync(fd);rejectVideo('worker');}
  return fd;
}

async function runWorker(dir:string,files:number[],signal:AbortSignal){
  const child=spawn('/usr/bin/setpriv',[
    '--no-new-privs','--pdeathsig','KILL','--','/usr/bin/prlimit',
    '--core=0','--cpu=30',compiled?'--as=1342177280':'--as=2147483648','--nofile=64','--fsize='+videoLimits.outputBytes,
    '--','/usr/bin/nice','-n','10',process.execPath,
    ...(compiled?['--jitless']:['--disable-wasm-trap-handler','--no-wasm-tier-up','--liftoff-only','--wasm-num-compilation-tasks=1']),
    '--max-old-space-size=32','--max-semi-space-size=1',worker,String(process.pid),
  ],{
    cwd:dir,detached:true,stdio:[files[0],'ignore','ignore',files[1],files[2],files[3]],
    env:{PATH:'/usr/bin',HOME:dir,TMPDIR:dir,LANG:'C',OPENBLAS_NUM_THREADS:'1',MALLOC_ARENA_MAX:'2'},
  });
  function stop(){
    if(child.pid && child.exitCode===null && child.signalCode===null){
      try{process.kill(-child.pid,'SIGKILL');}
      catch{child.kill('SIGKILL');}
    }
  }
  try{
    const result=new Promise<number|null>(resolve=>{
      child.once('error',()=>resolve(null));
      child.once('close',code=>resolve(code));
    });
    signal.addEventListener('abort',stop,{once:true});
    if(signal.aborted)stop();
    const code=await result;
    if(signal.aborted)throw signal.reason;
    if(code!==0)rejectVideo(code===65?'unsupported':code===66?'invalid':code===67?'limit':code===68?'timeout':'worker');
  }finally{signal.removeEventListener('abort',stop);}
}

function read(fd:number,limit:number){
  const {size,nlink}=fstatSync(fd);
  if(nlink!==0 || size<=0 || size>limit)rejectVideo('worker');
  const bytes=Buffer.alloc(size);
  if(readSync(fd,bytes,0,size,0)!==size)rejectVideo('worker');
  return bytes;
}
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function result(files:number[],video:Buffer,cover:Buffer):ProcessedClip{
  const meta=JSON.parse(read(files[3],512).toString('utf8'));
  const {width,height,durationMs,hasAudio}=meta;
  if(hash(video)!==meta.video || hash(cover)!==meta.cover || !Number.isInteger(width) || !Number.isInteger(height) ||
    Math.min(width,height)<2 || Math.min(width,height)>720 || Math.max(width,height)>1280 || width%2 || height%2 ||
    !Number.isInteger(durationMs) || durationMs<=0 || durationMs>videoLimits.duration*1000 ||
    cover.length<4 || cover.readUInt16BE(0)!==0xffd8 || cover.readUInt16BE(cover.length-2)!==0xffd9)
    rejectVideo('worker');
  const container=inspectContainer(video);
  if(!container.fastStart || container.hasAudio!==hasAudio)rejectVideo('worker');
  return {video,cover,width,height,durationMs,hasAudio};
}

export function openVideoProcessor(location:Location){
  const paths={...location};
  try{cleanLegacy(workspace(paths,false));}catch{rejectVideo('worker');}
  const uploads=openVideoUploads({stateDirectory:paths.stateDirectory,stagingDirectory:paths.stagingDirectory});
  let running:Promise<void>|undefined,controller:AbortController|undefined,closed=false;

  async function execute(owner:UploadIdentity,id:string,job:ClipJob,control:AbortController){
    const ms=job.timeoutMs??videoLimits.timeoutMs;
    if(!Number.isSafeInteger(ms) || ms<1 || ms>videoLimits.timeoutMs)rejectVideo('limit');
    const deadline=performance.now()+ms;
    const {signal}=control;
    const cancel=()=>control.abort(new ShortVideoError(job.retryOnDisconnect?'worker':'canceled'));
    const timeout=()=>control.abort(new ShortVideoError('timeout'));
    const timer=setTimeout(timeout,ms);
    job.signal?.addEventListener('abort',cancel,{once:true});
    if(job.signal?.aborted)cancel();
    let lease:string|undefined,watch:NodeJS.Timeout|undefined;
    let video:Buffer|undefined,cover:Buffer|undefined;
    const files:number[]=[];
    function check(){
      if(performance.now()>=deadline)timeout();
      if(signal.aborted)throw signal.reason;
    }
    async function authorize(phase:Parameters<ClipJob['authorized']>[0]){
      check();
      let aborted:()=>void;
      const stop=new Promise<never>((_,reject)=>{
        aborted=()=>reject(signal.reason);
        signal.addEventListener('abort',aborted,{once:true});
      });
      try{
        if(await Promise.race([job.authorized(phase,signal),stop])!==true)throw new UploadFault('unauthorized');
        check();
      }finally{signal.removeEventListener('abort',aborted!);}
    }
    try{
      await authorize('claim');
      const dir=workspace(paths);
      for(let i=0;i<4;i++)files.push(anonymous(dir));
      const claimed=uploads.claimToFd(owner,id,files[0]);
      lease=claimed.lease;
      if(claimed.until<=Date.now()+ms)rejectVideo('timeout');
      check();
      watch=setInterval(()=>{
        try{uploads.validate(owner,id,claimed.lease);}
        catch(error){control.abort(error);}
      },250);
      await runWorker(dir,files,signal);
      await authorize('read');
      uploads.validate(owner,id,lease);
      check();
      video=read(files[1],videoLimits.outputBytes);
      cover=read(files[2],videoLimits.coverBytes);
      let clip:ProcessedClip;
      try{clip=result(files,video,cover);}catch{rejectVideo('worker');}
      await authorize('deliver');
      // Recheck under BEGIN IMMEDIATE so abandonment cannot cross the handoff.
      uploads.handoff(owner,id,lease,()=>{check();return job.accept(clip);});
      lease=undefined;
    }catch(error){
      const reason=signal.aborted?signal.reason:error;
      if(lease){
        const discard=reason instanceof ShortVideoError && ['invalid','unsupported','canceled'].includes(reason.code);
        try{uploads.stopped(owner,id,lease,discard);}
        catch(e){if(!(e instanceof UploadFault && ['gone','not_found','conflict'].includes(e.code)))throw e;}
      }
      if(reason instanceof ShortVideoError || reason instanceof UploadFault)throw reason;
      rejectVideo('worker');
    }finally{
      clearTimeout(timer);
      clearInterval(watch);
      job.signal?.removeEventListener('abort',cancel);
      video?.fill(0);
      cover?.fill(0);
      let failed=false;
      for(const fd of files){try{closeSync(fd);}catch{failed=true;}}
      if(failed)rejectVideo('cleanup');
    }
  }
  return {
    uploads,
    sweep(){
      uploads.sweep();
      try{cleanLegacy(workspace(paths,false));}catch{rejectVideo('cleanup');}
    },
    async process(actor:UploadIdentity,id:string,job:ClipJob){
      if(closed)rejectVideo('worker');
      if(running)rejectVideo('busy');
      controller=new AbortController();
      // Set the busy guard before invoking any caller-supplied function.
      const stop=controller,owner={...actor};
      running=Promise.resolve().then(()=>execute(owner,id,job,stop));
      try{await running;}finally{running=undefined;controller=undefined;}
    },
    async close(){
      if(closed)return;
      closed=true;
      // A service shutdown is not a user cancellation. Keep valid input resumable.
      controller?.abort(new ShortVideoError('worker'));
      await running?.catch(()=>{});
      uploads.close();
    },
  };
}
