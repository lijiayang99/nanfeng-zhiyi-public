import {VIDEO_CONVERT_MS} from '../../../packages/contracts/video-upload.ts';
// Temporary staging only. Run synchronous SQLite work in a separate process.
// The boundary must authenticate the CURRENT request before every call.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, statfsSync, writeSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const MiB=1024*1024;
export const uploadLimits=Object.freeze({
  chunk:MiB, input:24*MiB, total:72*MiB, member:2, active:4, attemptsPerMember:64,
  idleMs:3_600_000, lifetimeMs:86_400_000, leaseMs:120_000, minLeaseMs:VIDEO_CONVERT_MS+5_000,
  database:80*MiB, diskReserve:1024*MiB, scratchAllowance:168*MiB,
});

type Fault='invalid'|'unauthorized'|'not_found'|'gone'|'conflict'|'checksum'|'capacity'|'busy'|'storage';
export class UploadFault extends Error {
  readonly code:Fault;
  readonly offset?:number;
  constructor(code:Fault,offset?:number){super(code);this.code=code;this.offset=offset;}
}
function fail(code:Fault,offset?:number):never{throw new UploadFault(code,offset);}
export type UploadIdentity={id:string;digest:string};
export type UploadStart={requestId:string;bytes:number;sha256:string};
export type UploadProgress={id:string;offset:number;bytes:number;expiresAt:number;ready:boolean};
export type VideoInput={id:string;lease:string;until:number;bytes:Buffer;sha256:string};
type Row=UploadStart & {id:string;offset:number;expires:number;created:number;closed:number|null;lease:string|null;until:number|null};
const uuid=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const hex=(v:unknown)=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const sha=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex');
function scope(actor:UploadIdentity) {
  if (!actor || (actor.id!=='a'&&actor.id!=='b') || !hex(actor.digest)) fail('unauthorized');
  return createHash('sha256').update('nf/video/upload/v1/'+actor.id+'/'+actor.digest).digest('hex');
}
function progress(row:Row):UploadProgress {
  return {id:row.id,offset:row.offset,bytes:row.bytes,expiresAt:row.expires,ready:row.offset===row.bytes};
}
const policy=uploadLimits;
const ddl=`
  PRAGMA foreign_keys=ON;
  PRAGMA secure_delete=ON;
  PRAGMA synchronous=FULL;
  PRAGMA temp_store=MEMORY;
  PRAGMA cache_size=-2048;
  PRAGMA mmap_size=0;
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, requestId TEXT NOT NULL,
    bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, expires INTEGER NOT NULL, closed INTEGER, lease TEXT, until INTEGER,
    UNIQUE(scope,requestId)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS pieces (
    id TEXT REFERENCES uploads(id) ON DELETE CASCADE, start INTEGER NOT NULL, data BLOB NOT NULL,
    PRIMARY KEY(id,start)
  ) STRICT, WITHOUT ROWID;
  CREATE TRIGGER IF NOT EXISTS purge AFTER UPDATE OF closed ON uploads
    WHEN NEW.closed IS NOT NULL BEGIN DELETE FROM pieces WHERE id=NEW.id; END;`;

function storageError(e:unknown):never {
  if(e instanceof UploadFault) throw e;
  const code=(e as {errcode?:number})?.errcode;
  fail(code===5 || code===6?'busy':'storage');
}
function openPrivate(state:string,staging:string){
  // Cold backup copies the entire application state tree, including hidden files.
  if(!isAbsolute(state) || !isAbsolute(staging) || resolve(state)!==realpathSync(state) ||
    resolve(staging)!==realpathSync(staging))fail('storage');
  const app=resolve(state),root=resolve(staging),path=join(root,'staging.sqlite');
  if(app==='/' || root==='/' || app===root || root.startsWith(app+'/') || app.startsWith(root+'/') ||
    !lstatSync(app).isDirectory()) fail('storage');
  const dir=lstatSync(root);
  if(!dir.isDirectory() || dir.uid!==process.getuid?.() || (dir.mode&0o077)!==0) fail('storage');
  // Never adopt a link or silently discard a different journal format.
  for(const suffix of ['','-journal','-wal','-shm']){
    const s=lstatSync(path+suffix,{throwIfNoEntry:false});
    if(s && (!s.isFile() || s.nlink!==1 || s.uid!==dir.uid || (s.mode&0o077)!==0 || suffix==='-wal'||suffix==='-shm')) fail('storage');
  }
  const fd=openSync(path,constants.O_CREAT|constants.O_RDWR|constants.O_NOFOLLOW,0o600);
  try { if(!fstatSync(fd).isFile()) fail('storage'); } finally { closeSync(fd); }
  const db=new DatabaseSync(path,{timeout:1500});
  try {
    db.exec('PRAGMA page_size=4096; PRAGMA auto_vacuum=FULL; PRAGMA journal_mode=DELETE;');
    db.exec('PRAGMA max_page_count='+policy.database/4096);
    for(const [key,expected] of Object.entries({page_size:4096,auto_vacuum:1,journal_mode:'delete',max_page_count:policy.database/4096}))
      if(db.prepare('PRAGMA '+key).get()?.[key]!==expected)fail('storage');
    db.exec(ddl);
    return {db,root};
  }catch(error){db.close();throw error;}
}

export function openVideoUploads(options:{stateDirectory:string;stagingDirectory:string;now?:()=>number}){
  const {stateDirectory,stagingDirectory,now=Date.now}=options;
  let opened:ReturnType<typeof openPrivate>;
  try { opened=openPrivate(stateDirectory,stagingDirectory); } catch(e){storageError(e);}
  const {db,root}=opened;
  // Reusing these statements caps retained native BLOB bindings even on older
  // Node 24 releases where statements have no explicit close operation.
  const insert=db.prepare('INSERT INTO pieces(id,start,data) VALUES(?,?,?)');
  const same=db.prepare('SELECT 1 FROM pieces WHERE id=? AND start=? AND data=?');
  function capacity(){
    const {bavail,bsize}=statfsSync(root);
    if(bavail*bsize<policy.diskReserve+policy.scratchAllowance) fail('capacity');
  }
  function sweep(at:number){
    db.prepare('DELETE FROM uploads WHERE closed IS NOT NULL AND closed<=?').run(at-policy.lifetimeMs);
    db.prepare("UPDATE uploads SET closed=?,sha256='',bytes=0,offset=0,lease=NULL,until=NULL WHERE closed IS NULL AND expires<=?").run(at,at);
    db.prepare('UPDATE uploads SET lease=NULL,until=NULL WHERE until<=?').run(at);
  }
  function transaction<T>(operation:(at:number)=>T):T{
    if(db.isTransaction)fail('busy');
    try {
      db.exec('BEGIN IMMEDIATE');
      const at=now();
      if(!Number.isSafeInteger(at) || at<0)fail('storage');
      sweep(at);
      // Expiry must also commit on a rejected lookup. Isolate the request's changes.
      db.exec('SAVEPOINT request');
      let result:T;
      try { result=operation(at); }
      catch(error){
        if(error instanceof UploadFault)db.exec('ROLLBACK TO request; COMMIT');
        throw error;
      }
      db.exec('COMMIT');
      return result;
    }catch(error){
      if(db.isTransaction)db.exec('ROLLBACK');
      storageError(error);
    }
  }
  function lookup(actor:UploadIdentity,id:string,allowClosed=false){
    if(!uuid(id))fail('invalid');
    const row=db.prepare('SELECT * FROM uploads WHERE scope=? AND id=?').get(scope(actor),id) as Row|undefined;
    if(!row)fail('not_found');
    if(row.closed!==null){if(!allowClosed)fail('gone');return row;}
    if(!Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>policy.input||
      !Number.isSafeInteger(row.offset)||row.offset<0||row.offset>row.bytes)fail('storage');
    return row;
  }
  function closeRow(id:string,at:number){
    db.prepare("UPDATE uploads SET closed=?,sha256='',bytes=0,offset=0 WHERE id=?").run(at,id);
  }
  function release(id:string){
    db.prepare('UPDATE uploads SET lease=NULL,until=NULL WHERE id=?').run(id);
  }
  // Iterate in primary key order. Do not materialize the entire query as an array.
  function verify(row:Row,out?:Buffer|number){
    let cursor=0;
    const digest=createHash('sha256');
    for(const part of db.prepare('SELECT start,data FROM pieces WHERE id=? ORDER BY start').iterate(row.id)){
      const data=part.data;
      if(part.start!==cursor || !(data instanceof Uint8Array) || data.byteLength!==Math.min(policy.chunk,row.bytes-cursor))
        fail('checksum',row.offset);
      try{
        digest.update(data);
        if(typeof out==='number'){
          if(writeSync(out,data,0,data.length,cursor)!==data.length)fail('storage');
        }else out?.set(data,cursor);
        cursor+=data.byteLength;
      }finally{
        // SQLite returns standalone BLOB copies. Drop each backing store now,
        // to cap memory use through consecutive synchronous calls.
        data.fill(0);
        if(data.buffer instanceof ArrayBuffer && data.byteLength===data.buffer.byteLength)
          data.buffer.transfer(0);
      }
    }
    if(cursor!==row.bytes || digest.digest('hex')!==row.sha256)fail('checksum',row.offset);
  }
  function currentLease(actor:UploadIdentity,id:string,lease:string){
    const row=lookup(actor,id);
    if(!uuid(lease) || row.lease!==lease)fail('conflict');
    return row;
  }
  function acquire<T extends Buffer|number>(actor:UploadIdentity,id:string,target:(size:number)=>T){
    return transaction(at=>{
      const row=lookup(actor,id);
      if(row.offset!==row.bytes) fail('conflict',row.offset);
      if(row.expires-at<policy.minLeaseMs)fail('gone');
      if(db.prepare('SELECT 1 FROM uploads WHERE lease IS NOT NULL LIMIT 1').get())fail('busy');
      const bytes=target(row.bytes);
      try{
        verify(row,bytes);
        const lease=randomUUID(),until=Math.min(row.expires,at+policy.leaseMs);
        if(until-now()<policy.minLeaseMs)fail('gone');
        db.prepare('UPDATE uploads SET lease=?,until=? WHERE id=?').run(lease,until,id);
        return {id,lease,until,bytes,sha256:row.sha256};
      }catch(error){if(typeof bytes!=='number')bytes.fill(0);throw error;}
    });
  }
  try{transaction(()=>{});}catch(error){db.close();throw error;}
  return {
    close(){db.close();},
    sweep(){transaction(()=>{});},
    begin(actor:UploadIdentity,input:UploadStart){
      return transaction(at=>{
        const key=scope(actor);
        if(!input || Object.keys(input).length!==3 || !uuid(input.requestId) || !hex(input.sha256) ||
          !Number.isSafeInteger(input.bytes) || input.bytes<1 || input.bytes>policy.input) fail('invalid');
        const old=db.prepare('SELECT * FROM uploads WHERE scope=? AND requestId=?').get(key,input.requestId) as Row|undefined;
        if(old){
          if(old.closed!==null)fail('gone');
          if(old.bytes!==input.bytes || old.sha256!==input.sha256)fail('conflict',old.offset);
          return progress(old);
        }
        const usage=db.prepare(`SELECT count(*) FILTER (WHERE owner=?) AS attempts,
          count(*) FILTER (WHERE closed IS NULL AND owner=?) AS mine,
          count(*) FILTER (WHERE closed IS NULL) AS active,coalesce(sum(bytes) FILTER (WHERE closed IS NULL),0) AS total FROM uploads`)
          .get(actor.id,actor.id)!;
        if(Number(usage.mine)>=policy.member || Number(usage.active)>=policy.active ||
          Number(usage.attempts)>=policy.attemptsPerMember || Number(usage.total)+input.bytes>policy.total)fail('capacity');
        capacity();
        const id=randomUUID();
        db.prepare('INSERT INTO uploads(id,owner,scope,requestId,bytes,sha256,created,expires) VALUES(?,?,?,?,?,?,?,?)')
          .run(id,actor.id,key,input.requestId,input.bytes,input.sha256,at,at+policy.idleMs);
        return progress(lookup(actor,id));
      });
    },
    status(actor:UploadIdentity,id:string){return transaction(()=>progress(lookup(actor,id)));},
    append(actor:UploadIdentity,id:string,offset:number,data:Buffer,sha256:string){
      return transaction(at=>{
        const row=lookup(actor,id);
        if(!Number.isSafeInteger(offset) || offset<0 || offset>=row.bytes || offset%policy.chunk!==0 ||
          !Buffer.isBuffer(data) || data.length!==Math.min(policy.chunk,row.bytes-offset) || !hex(sha256))fail('invalid',row.offset);
        if(offset>row.offset)fail('conflict',row.offset);
        // All work through SQLite binding is synchronous. Shared memory would
        // allow a writer to change the input between the hash and the INSERT.
        if(data.buffer instanceof SharedArrayBuffer)fail('invalid',row.offset);
        const part=data;
        if(sha(part)!==sha256)fail('checksum',row.offset);
        if(offset<row.offset){
          if(!same.get(id,offset,part))
            fail('conflict',row.offset);
          return progress(row);
        }
        capacity();
        insert.run(id,offset,part);
        if(offset+part.length===row.bytes)verify(row);
        const expires=Math.min(at+policy.idleMs,row.created+policy.lifetimeMs);
        db.prepare('UPDATE uploads SET offset=?,expires=? WHERE id=?').run(offset+part.length,expires,id);
        return progress(lookup(actor,id));
      });
    },
    // Cancel access now but keep the worker slot occupied until the bounded
    // lease expires. A cancelled process may still hold its input in RAM.
    abandon(actor:UploadIdentity,id:string){
      transaction(at=>{if(lookup(actor,id,true).closed===null)closeRow(id,at);});
    },
    // Internal only. Never serialize a lease or the original to an HTTP client.
    claim(actor:UploadIdentity,id:string):VideoInput{
      return acquire(actor,id,size=>Buffer.allocUnsafe(size));
    },
    claimToFd(actor:UploadIdentity,id:string,fd:number){
      const {lease,until}=acquire(actor,id,()=>{
        const file=fstatSync(fd);
        if(!file.isFile() || file.nlink!==0 || file.size!==0)fail('storage');
        return fd;
      });
      return {lease,until};
    },
    handoff(actor:UploadIdentity,id:string,lease:string,accept:()=>true){
      transaction(at=>{
        currentLease(actor,id,lease);
        if(accept()!==true)fail('storage');
        closeRow(id,at);
        release(id);
      });
    },
    validate(actor:UploadIdentity,id:string,lease:string){
      transaction(()=>{currentLease(actor,id,lease);});
    },
    // The supervisor calls this only after the child has stopped. Cancelled
    // jobs can release the occupied slot, never accept media or reopen input.
    stopped(actor:UploadIdentity,id:string,lease:string,discard:boolean){
      transaction(at=>{
        const row=lookup(actor,id,true);
        if(!uuid(lease) || row.lease!==lease)fail('conflict');
        if(discard && row.closed===null)closeRow(id,at);
        release(id);
      });
    },
    settle(actor:UploadIdentity,id:string,lease:string,outcome:'retry'|'consumed'|'rejected'){
      transaction(at=>{
        currentLease(actor,id,lease);
        if(outcome==='consumed'||outcome==='rejected')closeRow(id,at);
        else if(outcome!=='retry')fail('invalid');
        release(id);
      });
    },
  };
}
