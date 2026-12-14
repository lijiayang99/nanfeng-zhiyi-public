// Linux service only. The private UNIX socket trusts the chat process under the
// same service account. It cannot publish a message or receive a filesystem path.
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {chmodSync,closeSync,constants,fstatSync,lstatSync,openSync,opendirSync,rmdirSync,unlinkSync} from 'node:fs';
import {createConnection,createServer,type Socket} from 'node:net';
import {dirname,join} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {openVideoProcessor} from './processor.ts';
import {acceptClip,privateDir,separate,validId} from './receipt.ts';
import {UploadFault} from './uploads.ts';
import {ShortVideoError,videoLimits} from './mp4.ts';
import {authMs,channel,exact,hex,maxClients,processMs,uploadMs,validPath,type Phase} from './daemon-wire.ts';

export type DaemonPaths={stateDirectory:string;stagingDirectory:string;workRoot:string;pending:string;socketPath:string};
type Processor=ReturnType<typeof openVideoProcessor>;

function invalid():never{throw new UploadFault('invalid');}
function checkPaths(p:DaemonPaths){
  if(!process.getuid?.()||!validPath(p.socketPath))invalid();
  const roots=[p.stateDirectory,p.stagingDirectory,p.workRoot,p.pending,dirname(p.socketPath)];
  for(const [i,dir] of roots.entries()){
    privateDir(dir);
    if((lstatSync(dir).mode&0o7777)!==0o700)invalid();
    for(const other of roots.slice(i+1)){
      if(dir===other||dir.startsWith(other+'/')||other.startsWith(dir+'/'))invalid();
    }
  }
  separate(p.pending,p.stateDirectory);
}

// A dedicated empty DB holds only a process lock. The kernel releases it on
// SIGKILL. Never acquire an exclusive lock on the upload database itself.
function exclusive(dir:string){
  const path=join(dir,'daemon.lock');
  if(!lstatSync(path,{throwIfNoEntry:false}))
    closeSync(openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR|constants.O_NOFOLLOW,0o600));
  const st=lstatSync(path);
  if(st.uid!==process.getuid?.()||!st.isFile()||st.nlink!==1||(st.mode&0o7777)!==0o600||st.size!==0)invalid();
  const db=new DatabaseSync(path,{timeout:0});
  try{db.exec('BEGIN EXCLUSIVE');return db;}
  catch{db.close();throw new UploadFault('busy');}
}
async function clearStale(path:string){
  const old=lstatSync(path,{throwIfNoEntry:false});
  if(!old)return;
  if(!old.isSocket()||old.uid!==process.getuid?.()||old.nlink!==1||(old.mode&0o7777)!==0o600)invalid();
  const stale=await new Promise<boolean>(resolve=>{
    const probe=createConnection({path});
    function done(ok:boolean){probe.destroy();resolve(ok);}
    probe.once('error',e=>done((e as NodeJS.ErrnoException).code==='ECONNREFUSED'));
    probe.once('connect',()=>done(false));
    probe.setTimeout(1000,()=>done(false));
  });
  const current=lstatSync(path);
  if(!stale||current.dev!==old.dev||current.ino!==old.ino||!current.isSocket())throw new UploadFault('busy');
  unlinkSync(path);
}

// Only the lock-holding daemon touches unfinished folders. Both this scan
// and acceptClip run synchronously on its main thread, never across an await.
// The chat service owns reconciliation of the final UUID folders.
const parts=['movie','poster','receipt'] as const;
const maxima=[videoLimits.outputBytes,videoLimits.coverBytes,1024];
function removeInterrupted(path:string,cutoff:number){
  const dir=lstatSync(path,{throwIfNoEntry:false});
  if(!dir?.isDirectory()||dir.uid!==process.getuid?.()||(dir.mode&0o7777)!==0o700||dir.mtimeMs>=cutoff)return;
  const fd=openSync(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{
    const current=fstatSync(fd);
    if(current.dev!==dir.dev||current.ino!==dir.ino||current.ctimeMs!==dir.ctimeMs)return;
    const base='/proc/self/fd/'+fd;
    const files=opendirSync(base);
    let count=0;
    try{
      for(let entry=files.readSync();entry;entry=files.readSync()){
        const index=parts.findIndex(name=>name===entry.name);
        if(index<0||!entry.isFile())return;
        const info=lstatSync(join(base,entry.name));
        if(!info.isFile()||info.uid!==dir.uid||info.nlink!==1||(info.mode&0o7777)!==0o600||
           info.size>maxima[index]||info.mtimeMs>=cutoff)return;
        count++;
      }
    }finally{files.closeSync();}
    // acceptClip creates movie, then poster, then receipt. Remove in reverse
    // order so an interrupted cleanup still leaves a known prefix.
    for(let i=0;i<count;i++)if(!lstatSync(join(base,parts[i]),{throwIfNoEntry:false}))return;
    if(fstatSync(fd).ctimeMs!==dir.ctimeMs)return;
    for(let i=count-1;i>=0;i--)unlinkSync(join(base,parts[i]));
    const after=lstatSync(path,{throwIfNoEntry:false});
    if(after?.dev===dir.dev&&after.ino===dir.ino)rmdirSync(path);
  }finally{closeSync(fd);}
}
function cleanInterrupted(pending:string){
  try{
    privateDir(pending);
    const cutoff=Date.now()-10*60_000;
    const folders=opendirSync(pending);
    try{
      // Normally at most four pending items. Bound work on an abnormal root.
      for(let i=0;i<32;i++){
        const entry=folders.readSync();
        if(!entry)break;
        if(entry.isDirectory()&&/^\.making-[a-zA-Z0-9]{6}$/.test(entry.name))
          removeInterrupted(join(pending,entry.name),cutoff);
      }
    }finally{folders.closeSync();}
  }catch{console.error('Video pending maintenance failed.');}
}

function roomForReceipt(pending:string,id:string){
  if(lstatSync(join(pending,id),{throwIfNoEntry:false}))throw new UploadFault('conflict');
  const dir=opendirSync(pending);
  try{
    for(let count=0;dir.readSync();count++)if(count>=3)throw new UploadFault('capacity');
  }finally{dir.closeSync();}
}

async function serve(socket:Socket,p:DaemonPaths,processor:Processor,lookup:(id:string)=>unknown){
  const link=channel(socket,true);
  let timer=setTimeout(link.cancel,uploadMs);
  async function authorize(phase:Phase|'upload'|'confirm'){
    const nonce=randomBytes(16).toString('hex');
    const limit=setTimeout(link.cancel,authMs);
    try{
      link.send({phase,nonce});
      const {msg,body}=await link.read();
      if(body){body.fill(0);invalid();}
      if(!exact(msg,'nonce','ok')||msg.nonce!==nonce||msg.ok!==true)return false;
      // A single immediate can run in the same poll turn as the data
      // callback, before a queued socket FIN or reset is observable.
      await nextTurn();
      if(phase==='confirm')await nextTurn();
      return !link.signal.aborted&&!socket.destroyed&&!socket.readableEnded;
    }finally{clearTimeout(limit);}
  }
  async function handle(msg:Record<string,unknown>,body?:Buffer){
    const {op,id,actor}=msg;
    if(!exact(actor,'id','digest')||(actor.id!=='a'&&actor.id!=='b')||!hex(actor.digest))
      throw new UploadFault('unauthorized');
    const owner={id:actor.id,digest:actor.digest};
    const {uploads}=processor;
    if(op==='process'){
      if(!exact(msg,'op','actor','ticket')||!exact(msg.ticket,'id','requestId'))invalid();
      const {id,requestId}=msg.ticket;
      if(typeof id!=='string'||typeof requestId!=='string'||!validId(id)||!validId(requestId))invalid();
      const ticket={id,requestId};
      clearTimeout(timer);
      timer=setTimeout(link.cancel,processMs);
      await processor.process(owner,id,{
        signal:link.signal,retryOnDisconnect:true,
        async authorized(phase,signal){
          if(signal.aborted||!await authorize(phase)||signal.aborted)return false;
          // Require a fresh exchange on the same live channel after the
          // application approved delivery. A lost final ACK still requires
          // the application to recheck its own decision before publishing.
          if(phase==='deliver')return await authorize('confirm')&&!signal.aborted;
          if(phase==='claim'){
            // status checks the actor before looking up the immutable attempt ID.
            uploads.status(owner,id);
            if(lookup(id)!==requestId)throw new UploadFault('conflict');
            roomForReceipt(p.pending,id);
          }
          return true;
        },
        accept(result){
          if(link.signal.aborted||socket.destroyed||socket.readableEnded)throw new UploadFault('unauthorized');
          return acceptClip(p.pending,p.stateDirectory,owner.digest,ticket,result);
        }
      });
      return true;
    }
    if(op==='abandon'&&exact(msg,'op','actor','id')&&typeof id==='string'&&validId(id)){
      uploads.abandon(owner,id);
      return true;
    }
    if(op!=='begin'&&op!=='append'&&op!=='status')invalid();
    if(!await authorize('upload'))throw new UploadFault('unauthorized');
    if(op==='begin'&&exact(msg,'op','actor','input')&&exact(msg.input,'requestId','bytes','sha256')){
      const {requestId,bytes,sha256}=msg.input;
      if(typeof requestId!=='string'||typeof bytes!=='number'||!hex(sha256))invalid();
      return uploads.begin(owner,{requestId,bytes,sha256});
    }
    if(typeof id!=='string'||!validId(id))invalid();
    if(op==='status'&&exact(msg,'op','actor','id'))return uploads.status(owner,id);
    if(op==='append'&&exact(msg,'op','actor','id','offset','length','hash')&&body&&
        body.length===msg.length&&typeof msg.offset==='number'&&hex(msg.hash))
      return uploads.append(owner,id,msg.offset,body,msg.hash);
    invalid();
  }
  try{
    const {msg,body}=await link.read();
    try{link.send({result:await handle(msg,body)});}
    finally{body?.fill(0);}
  }catch(e){
    if(!link.signal.aborted){
      try{
        link.send(e instanceof ShortVideoError?{error:'process',code:e.code}:
          {error:'upload',code:e instanceof UploadFault?e.code:'storage'});
      }catch{link.cancel();}
    }
  }finally{
    clearTimeout(timer);
    socket.destroySoon();
  }
}

export async function startVideoDaemon(options:DaemonPaths){
  const p={...options};
  checkPaths(p);
  const lock=exclusive(p.stagingDirectory);
  let processor:Processor|undefined,reader:DatabaseSync|undefined,sweep:NodeJS.Timeout|undefined;
  let closing:Promise<void>|undefined;
  const clients=new Set<Socket>();
  const server=createServer();
  function close(){
    return closing??=(async()=>{
      clearInterval(sweep);
      const stopped=new Promise<void>(resolve=>server.close(()=>resolve()));
      try{
        // Abort the processor as a service shutdown first. An interrupted user
        // conversion can then be resumed on the next service start.
        const done=processor?.close();
        for(const socket of clients)socket.destroy();
        await done;
      }finally{
        await stopped;
        try{reader?.close();}finally{lock.close();}
      }
    })();
  }
  try{
    await clearStale(p.socketPath);
    processor=openVideoProcessor(p);
    // Uploads do not expose requestId to HTTP. Read only this non-secret binding.
    reader=new DatabaseSync(join(p.stagingDirectory,'staging.sqlite'),{readOnly:true,timeout:500});
    const binding=reader.prepare('SELECT requestId FROM uploads WHERE id=?');
    const worker=processor;
    server.on('connection',socket=>{
      if(closing||clients.size>=maxClients){socket.destroy();return;}
      clients.add(socket);
      socket.once('close',()=>clients.delete(socket));
      void serve(socket,p,worker,id=>binding.get(id)?.requestId).catch(()=>socket.destroy());
    });
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject);
      // Bind with 0600 even in the brief interval before listen completes.
      const mask=process.umask(0o177);
      try{
        server.listen({path:p.socketPath,backlog:maxClients},()=>{
          server.off('error',reject);
          resolve();
        });
      }finally{process.umask(mask);}
    });
    chmodSync(p.socketPath,0o600);
    server.on('error',()=>{void close();});
    cleanInterrupted(p.pending);
    let minutes=0;
    sweep=setInterval(()=>{
      if(++minutes%15===0)cleanInterrupted(p.pending);
      try{worker.sweep();}
      catch{console.error('Video staging maintenance failed.');}
    },60_000);
    return {close};
  }catch(e){await close();throw e;}
}

if(import.meta.main){
  process.umask(0o077);
  try{
    if(process.argv.length!==7)invalid();
    const [stateDirectory,stagingDirectory,workRoot,pending,socketPath]=process.argv.slice(2);
    const service=await startVideoDaemon({stateDirectory,stagingDirectory,workRoot,pending,socketPath});
    function stop(){void service.close().catch(()=>{process.exitCode=1;});}
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
    console.log('Video daemon ready.');
  }catch{console.error('Video daemon unavailable.');process.exitCode=1;}
}
