// Run only under the local supervisor. Do not import any application or store.
import { createHash } from 'node:crypto';
import { fstatSync, readFileSync, writeFileSync } from 'node:fs';
import { normalizeShortVideo, ShortVideoError, videoLimits } from './normalize.ts';

function hash(data:Buffer){return createHash('sha256').update(data).digest('hex');}
async function run(){
  if(String(process.ppid)!==process.argv[2] || process.ppid<=1) return 70;
  for(const fd of [0,3,4,5]){
    const file=fstatSync(fd);
    if(!file.isFile() || file.nlink!==0 || (fd===0?file.size<1||file.size>videoLimits.inputBytes:file.size!==0))return 70;
  }
  const input=readFileSync('/proc/self/fd/0');
  try{
    const {video,cover,info}=await normalizeShortVideo(input,{workRoot:process.cwd(),anonymous:true});
    const {width,height,durationMs,hasAudio}=info;
    writeFileSync(5,JSON.stringify({width,height,durationMs,hasAudio,video:hash(video),cover:hash(cover)}));
    return 0;
  }finally{input.fill(0);}
}
try{process.exitCode=await run();}
catch(error){
  process.exitCode=error instanceof ShortVideoError?
    ({unsupported:65,invalid:66,limit:67,timeout:68,canceled:69,busy:70,worker:70,cleanup:70})[error.code]:70;
}
