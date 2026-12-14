import {lstatSync,openSync,closeSync,readSync,constants,fstatSync} from 'node:fs';
import {createPublicKey} from 'node:crypto';
import {join} from 'node:path';
import type {Transcribe} from './transcription.ts';
import {openVoiceLink,VoiceLinkUnavailable} from './voice-link.ts';

// The SSH process connects after login on the home computer. No resident
// recognizer, model credentials or fallback service on the chat server.
function currentPin(){
  const fd=openSync('/run/nanfeng-voice-public',constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const file=fstatSync(fd);
    if(!file.isFile()||file.uid!==0||file.nlink!==1||(file.mode&0o022)||file.size!==59)return;
    const bytes=Buffer.alloc(60);
    if(readSync(fd,bytes)!==59)return;
    const encoded=bytes.subarray(0,59).toString('latin1');
    const der=Buffer.from(encoded,'base64url');
    if(der.length!==44||der.toString('base64url')!==encoded)return;
    return createPublicKey({format:'der',type:'spki',key:der});
  }finally{closeSync(fd);}
}
export async function cloudVoice(runtime:string,pin:()=>ReturnType<typeof currentPin>=currentPin) {
  const link=await openVoiceLink(runtime,pin);
  function available(){
    try{
      return !lstatSync(join(runtime,'call.active'),{throwIfNoEntry:false}) &&
        !lstatSync(join(runtime,'..','nanfeng-switching'),{throwIfNoEntry:false}) &&
        link.available() && pin()?.asymmetricKeyType==='ed25519';
    }catch{return false;}
  }
  const convert:Transcribe=async (input,signal)=>{
    if(!available())throw new VoiceLinkUnavailable();
    const stop=new AbortController();
    const interval=setInterval(()=>{if(!available())stop.abort(new VoiceLinkUnavailable());},150);
    const verify=async()=>{
      if(!available())throw new VoiceLinkUnavailable();
      await input.verify?.();
      if(!available())throw new VoiceLinkUnavailable();
    };
    try{return await link.transcribe({...input,verify},AbortSignal.any([signal,stop.signal]));}
    finally{clearInterval(interval);}
  };
  return {transcribe:Object.assign(convert,{available}),close:link.close};
}
