import {open,lstat,unlink} from 'node:fs/promises';
import {join} from 'node:path';

// One-way state requirement. No content or identifiers. A failed first
// promotion may conservatively require the compatible reader as well.
export const clipFloor='.requires-clips-v1';
export async function requireClipReader(root:string) {
  await unlink(join(root,'.clip-cold-ready')).catch(e=>{
    if(e.code!=='ENOENT')throw e;
  });
  const file=join(root,clipFloor);
  try{
    const handle=await open(file,'wx',0o600);
    try{await handle.sync();}finally{await handle.close();}
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=='EEXIST'||!(await lstat(file)).isFile())throw error;
  }
  const dir=await open(root,'r');
  try{await dir.sync();}finally{await dir.close();}
}
