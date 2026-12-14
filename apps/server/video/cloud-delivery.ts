import fs,{constants} from 'node:fs';
import {join} from 'node:path';
import {videoLimits} from './mp4.ts';
import {uploadLimits} from './uploads.ts';
import {connectVideoDaemon} from './daemon.ts';
import type {DeliveryOptions} from './send.ts';

const sockets='/run/nanfeng-clips/ipc', socket=join(sockets,'video.sock');
const pending='/var/lib/nanfeng-clips/pending', state='/var/lib/nanfeng';
const ready=join(sockets,'ready'), marker=Buffer.from('nanfeng-clips-v1\n');
const flags=constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK;

function directory(path:string,uid:number){
  const info=fs.lstatSync(path);
  if(!info.isDirectory()||info.uid!==uid||(info.mode&0o7777)!==0o700||fs.realpathSync(path)!==path)
    throw Error('invalid_private_directory');
  return info.dev;
}

function installed(runtime:string){
  const uid=process.getuid?.();
  if(!uid)return false;
  // The previous v1 worker cannot distinguish a valid MOV from corrupt input.
  // Enable the new picker only for the independently verified processor build.
  if(fs.realpathSync('/opt/nanfeng/clips/current')!==
    '/opt/nanfeng/clips/releases/example-build-disabled')return false;
  directory(runtime,uid);
  directory(sockets,uid);
  // Same-device bind mounts may still need a verified copy. A cross-device or unsafe pending
  // root must disable this feature before the chat server constructs routes.
  const dev=directory(pending,uid);
  if(directory(state,uid)!==dev||directory(join(state,'media'),uid)!==dev)return false;
  const peer=fs.lstatSync(socket);
  if(!peer.isSocket()||peer.uid!==uid||peer.nlink!==1||(peer.mode&0o7777)!==0o600)return false;
  const before=fs.lstatSync(ready);
  if(!before.isFile()||before.uid!==uid||before.nlink!==1||(before.mode&0o7777)!==0o600||before.size!==marker.length)
    return false;
  const fd=fs.openSync(ready,flags);
  try{
    const file=fs.fstatSync(fd);
    if(file.dev!==before.dev||file.ino!==before.ino||file.ctimeMs!==before.ctimeMs)return false;
    const bytes=Buffer.alloc(marker.length+1);
    return fs.readSync(fd,bytes)===marker.length&&bytes.subarray(0,marker.length).equals(marker);
  }finally{fs.closeSync(fd);}
}

function availableKiB(){
  // procfs reports a zero stat size. Bound the read independently of stat.
  const fd=fs.openSync('/proc/meminfo',flags);
  try{
    const buffer=Buffer.alloc(16*1024);
    const size=fs.readSync(fd,buffer);
    if(!size||size===buffer.length)return 0;
    const lines=buffer.toString('utf8',0,size).split('\n').filter(line=>line.startsWith('MemAvailable:'));
    if(lines.length!==1)return 0;
    const match=/^MemAvailable:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/.exec(lines[0]);
    const value=Number(match?.[1]);
    return Number.isSafeInteger(value)?value:0;
  }finally{fs.closeSync(fd);}
}

// No environment path overrides or fallback to processing on the chat thread.
// A deployment or verification failure only turns off new video conversions.
export function cloudDelivery(runtime:string):DeliveryOptions|undefined{
  try{
    if(!installed(runtime))return;
    const active=join(runtime,'call.active');
    return {pending,daemon:connectVideoDaemon(socket),canConvert(phase='start'){
      try{
        if(fs.lstatSync(active,{throwIfNoEntry:false})||
          fs.lstatSync('/run/nanfeng-switching',{throwIfNoEntry:false}))return false;
        if(!installed(runtime)||availableKiB()<(phase==='running'?110:260)*1024)return false;
        const disk=fs.statfsSync(pending);
        const output=phase==='running'?0:videoLimits.outputBytes+videoLimits.coverBytes+4096;
        return disk.bavail*disk.bsize>=uploadLimits.diskReserve+output;
      }catch{return false;}
    }};
  }catch{return;}
}
