import {VIDEO_CONVERT_MS} from '../../../packages/contracts/video-upload.ts';
import type {Socket} from 'node:net';
import {dirname,isAbsolute,resolve} from 'node:path';
import {VIDEO_CHUNK_BYTES} from '../../../packages/contracts/video-upload.ts';

export const maxClients=8, uploadMs=10_000, processMs=VIDEO_CONVERT_MS+5_000, authMs=4_000;
export type Phase='claim'|'read'|'deliver';
export function validPath(path:string){
  return isAbsolute(path)&&resolve(path)===path&&dirname(path)!=='/'&&!path.includes('\0')&&Buffer.byteLength(path)<=107;
}
export function exact<K extends string>(value:unknown,...keys:K[]):value is Record<K,unknown>{
  return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}
export function hex(value:unknown):value is string{return typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);}

type Frame={msg:Record<string,unknown>;body?:Buffer};
const maxHeader=1024;
function packet(msg:unknown){
  const text=JSON.stringify(msg);
  const size=Buffer.byteLength(text);
  if(size>maxHeader)throw Error('invalid');
  const frame=Buffer.alloc(2+size);
  frame.writeUInt16BE(size);
  frame.write(text,2);
  return frame;
}

// Exactly one request per connection. Two-byte JSON length and optionally
// one raw append body. No unbounded concatenation, pipelining or path fields.
export function channel(socket:Socket,server:boolean){
  const control=new AbortController();
  const {signal}=control;
  let pending:PromiseWithResolvers<Frame>|undefined;
  let message:Record<string,unknown>|undefined;
  let buffer=Buffer.alloc(2),used=0,header=false;
  function cancel(){
    if(!signal.aborted)control.abort();
    buffer.fill(0);
    pending?.reject(Error('closed'));
    pending=undefined;
    socket.destroy();
  }
  socket.on('error',cancel).once('end',cancel).once('close',cancel);
  function reset(length:number){
    buffer=Buffer.alloc(length);
    used=0;
  }
  socket.on('data',(part:Buffer)=>{
    try{
      for(let at=0;at<part.length;){
        if(!pending)throw Error('unexpected');
        const n=part.copy(buffer,used,at,at+buffer.length-used);
        at+=n;used+=n;
        if(used!==buffer.length)continue;
        if(!header){
          const size=buffer.readUInt16BE();
          if(!size||size>maxHeader)throw Error('invalid');
          header=true;
          reset(size);
          continue;
        }
        let body:Buffer|undefined;
        if(!message){
          const text=new TextDecoder('utf-8',{fatal:true}).decode(buffer);
          buffer.fill(0);
          const msg=JSON.parse(text);
          if(!msg||typeof msg!=='object'||Array.isArray(msg)||JSON.stringify(msg)!==text)throw Error('invalid');
          message=msg;
          if(server&&msg.op==='append'){
            if(!Number.isSafeInteger(msg.length)||msg.length<1||msg.length>VIDEO_CHUNK_BYTES)throw Error('invalid');
            reset(msg.length);
            continue;
          }
        }else body=buffer;
        if(at!==part.length)throw Error('extra');
        pending.resolve({msg:message!,body});
        pending=undefined;
        message=undefined;
        header=false;
        reset(2);
      }
    }catch{cancel();}finally{part.fill(0);}
  });
  function send(msg:unknown,bytes?:Buffer){
    if(signal.aborted||socket.destroyed)throw Error('closed');
    const data=packet(msg);
    socket.write(data,()=>data.fill(0));
    if(bytes)socket.write(bytes);
  }
  function read(){
    if(signal.aborted||pending)throw Error('closed');
    pending=Promise.withResolvers<Frame>();
    return pending.promise;
  }
  return {read,send,cancel,signal};
}
