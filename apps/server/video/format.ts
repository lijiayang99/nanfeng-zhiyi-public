import type {ClipData} from '../persistence/videos.ts';

const int=(n:number,max:number)=>Number.isSafeInteger(n)&&n>0&&n<=max;
export function validClip(data:ClipData){
  return !!data && typeof data.video?.key==='string' && typeof data.cover?.key==='string' &&
    Object.keys(data).length===6 && Object.keys(data.video).length===2 && Object.keys(data.cover).length===2 && int(data.width,1280) && int(data.height,1280) && !(data.width%2 || data.height%2) &&
    Math.min(data.width,data.height)<=720 && int(data.durationMs,30000) && typeof data.hasAudio==='boolean' &&
    int(data.video?.bytes,12*1024*1024)&&int(data.cover?.bytes,512*1024) &&
    /^[a-f0-9]{48}\.mp4$/.test(data.video.key) && /^[a-f0-9]{48}\.jpg$/.test(data.cover.key);
}
