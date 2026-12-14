import { createServer } from 'node:net';
import type { Store } from './store.ts';

type Backend = Pick<Store,'importArchive'|'archiveBatchStatus'|'hideArchiveBatch'>;

// Only available via the owner's 0700 systemd runtime directory. No public write endpoint.
export function archiveSocket(path:string, store:Backend) {
  let busy=false;
  return createServer({allowHalfOpen:true}, socket=>{
    socket.on('error',()=>socket.destroy());
    if(busy){socket.end('{"error":"busy"}');return;}
    busy=true;
    let processing=false;
    socket.once('close',()=>{if(!processing)busy=false;});
    socket.setTimeout(30000,()=>socket.destroy());
    const pieces:Buffer[]=[];
    let size=0;
    socket.on('data',data=>{
      size+=data.length;
      if(size>3*1024*1024){ socket.destroy();return; }
      pieces.push(data);
    });
    socket.on('end',async()=>{
      if(socket.destroyed)return;
      processing=true;
      try{
        const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(pieces)));
        const {action,batch}=input;
        if(typeof batch!=='string'||!/^[0-9a-f]{64}$/.test(batch))throw Error();
        if(action==='append' && Array.isArray(input.entries) && input.entries.length>0){
          const result=await store.importArchive(batch,input.entries);
          socket.end(JSON.stringify({inserted:result.inserted,existing:result.existing}));
        }else if(action==='status'){
          const {total,visible}=await store.archiveBatchStatus(batch);
          socket.end(JSON.stringify({total,visible}));
        }else if(action==='hide' && input.confirm===batch){
          socket.end(JSON.stringify({result:await store.hideArchiveBatch(batch)}));
        }else throw Error();
      }catch{socket.end('{"error":"rejected"}');}
      finally{busy=false;}
    });
  }).listen(path);
}
