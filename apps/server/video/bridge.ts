import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,mkdir,open,readdir,rmdir,statfs,unlink,type FileHandle} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {privateDir,validId} from './receipt.ts';

// This root is excluded by the existing /.snapshot-* cold-copy rule. It must
// also be absent before issuing the cold permit, including on a failed copy.
export const pinRoot='.snapshot-clip-pin';
type Input={name:'movie'|'poster';from:string;to:string;bytes:number;sha:string};
export type Pin=Input & {stage:string};
export function pins(state:string,id:string,items:Input[]):Pin[]{
  if(!validId(id))throw Error('invalid_id');
  return items.map(item=>({...item,stage:join(state,pinRoot,id,item.name)}));
}
function code(e:unknown){return (e as NodeJS.ErrnoException).code;}
export async function stat(path:string){
  try{return await lstat(path);}catch(e){if(code(e)!=='ENOENT')throw e;}
}
export async function sync(dir:string){
  const fd=await open(dir,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{await fd.sync();}finally{await fd.close();}
}
export async function sameFile(a:string,b:string){
  try{
    // Linux inode numbers need not fit into a JavaScript safe integer.
    const x=await lstat(a,{bigint:true}),y=await lstat(b,{bigint:true});
    return x.isFile()&&y.isFile()&&x.dev===y.dev&&x.ino===y.ino;
  }catch(e){if(code(e)!=='ENOENT')throw e;return false;}
}
async function folder(path:string,parent:string,create=false){
  if(create){
    try{await mkdir(path,{mode:0o700});await sync(parent);}
    catch(e){if(code(e)!=='EEXIST')throw e;}
  }
  const st=await stat(path);
  if(!st)return false;
  if(privateDir(path)!==privateDir(parent)||(st.mode&0o7777)!==0o700)throw Error('invalid_pin_directory');
  return true;
}
export async function stagedIds(state:string){
  const dir=join(state,pinRoot);
  return await folder(dir,state)?readdir(dir):[];
}
export async function removeEmptyRoot(state:string){
  const path=join(state,pinRoot);
  if(!await folder(path,state))return;
  try{await rmdir(path);await sync(state);}
  catch(e){if(!['ENOTEMPTY','ENOENT'].includes(code(e)??''))throw e;}
}

// Stream both hashing and optional copying. Do not materialize a whole movie
// on the chat heap. A prefix is used only to recognize an interrupted .part.
async function hash(path:string,bytes:number,output?:FileHandle,prefix=false,signal?:AbortSignal){
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const st=await fd.stat();
    if(!st.isFile()||st.uid!==process.getuid?.()||(st.mode&0o7777)!==0o600||
       (prefix?st.size<bytes:st.size!==bytes))throw Error('invalid_size');
    const digest=createHash('sha256');
    const chunk=Buffer.alloc(64*1024);
    try{
      let pos=0;
      while(pos<bytes){
        signal?.throwIfAborted();
        const {bytesRead:n}=await fd.read(chunk,0,Math.min(chunk.length,bytes-pos),pos);
        if(!n)throw Error('invalid_size');
        digest.update(chunk.subarray(0,n));
        if(output)await output.writeFile(chunk.subarray(0,n));
        pos+=n;
      }
      if((await fd.stat()).size!==st.size)throw Error('invalid_size');
      return digest.digest('hex');
    }finally{chunk.fill(0);}
  }finally{await fd.close();}
}
async function verify(path:string,file:Pin,signal?:AbortSignal){
  if(await hash(path,file.bytes,undefined,false,signal)!==file.sha)throw Error('invalid_hash');
}

// Validate the whole folder before unlinking anything. A previous crash
// between linking a completed copy and unlinking .part can leave both names.
export async function inspectPins(state:string,id:string,files:Pin[],sent=false){
  const root=join(state,pinRoot),dir=join(root,id);
  if(!await folder(root,state)||!await folder(dir,root))return false;
  const names=await readdir(dir);
  if(names.some(name=>!files.some(x=>name===x.name||name===x.name+'.part')))throw Error('unknown_pin');
  for(const file of files){
    const partial=file.stage+'.part';
    const tmp=await stat(partial),ready=await stat(file.stage);
    if(ready){
      await verify(file.stage,file);
      const source=await sameFile(file.stage,file.from),media=await sameFile(file.stage,file.to);
      if(sent&&!media&&!await sameFile(file.from,file.to))throw Error('replaced_clip');
      // A sent file can also be held by a live snapshot. Unpublished pins
      // must have no links outside the three private paths and .part.
      if(!(sent&&media)&&ready.nlink!==1+Number(source)+Number(media)+Number(!!tmp))
        throw Error('unknown_pin_link');
    }else if(sent){
      // A crash in post-commit cleanup may leave just one pin.
      await verify(file.to,file);
    }
    if(tmp){
      if(ready){
        if(tmp.nlink!==2||!await sameFile(partial,file.stage))throw Error('conflicting_copy');
      }else if(tmp.nlink!==1||tmp.size>file.bytes||
        await hash(partial,tmp.size)!==await hash(file.from,tmp.size,undefined,true))throw Error('invalid_partial');
    }
  }
  return true;
}
async function stage(file:Pin,signal?:AbortSignal){
  const partial=file.stage+'.part';
  if(await stat(partial))await unlink(partial); // validated by inspectPins
  if(await stat(file.stage))return;
  try{
    // Keep the original inode when both paths share a mount. Matching st_dev
    // alone is not sufficient in systemd's private mount namespace.
    await link(file.from,file.stage);
    return;
  }catch(e){if(code(e)!=='EXDEV')throw e;}
  const space=await statfs(dirname(file.stage));
  if(space.bavail*space.bsize<1024**3+file.bytes+4096)throw Error('insufficient_space');
  const dst=await open(partial,'wx',0o600);
  try{
    if(await hash(file.from,file.bytes,dst,false,signal)!==file.sha)throw Error('invalid_hash');
    await dst.sync();
  }finally{await dst.close();}
  await verify(partial,file,signal);
  // link has no overwrite mode, unlike rename. Both names are local here.
  await link(partial,file.stage);
  await unlink(partial);
}

export async function preparePins(state:string,id:string,files:Pin[],signal?:AbortSignal){
  const root=join(state,pinRoot),dir=join(root,id);
  await folder(root,state,true);
  await folder(dir,root,true);
  await inspectPins(state,id,files);
  for(const file of files){
    signal?.throwIfAborted();
    await stage(file,signal);
  }
  await sync(dir);
  await sync(root);
  await sync(state);
}
export async function verifySources(files:Pin[],signal?:AbortSignal){
  for(const file of files)await verify(file.from,file,signal);
}

// Only after validation, before releasing the corresponding external receipt.
export async function discardPins(state:string,id:string,files:Pin[]){
  const root=join(state,pinRoot),dir=join(root,id);
  for(const file of files)for(const path of [file.stage+'.part',file.stage]){
    try{await unlink(path);}catch(e){if(code(e)!=='ENOENT')throw e;}
  }
  await rmdir(dir);
  await sync(root);
  await removeEmptyRoot(state);
}
