import {VIDEO_CONVERT_MS} from '../../../packages/contracts/video-upload.ts';
import {createVideoUploadRoutes,currentActor,type VideoUploadStore,type VideoUploadActor,type VideoUploadGuard} from './upload-route.ts';
import {json,RequestError,type AuthenticatedRoute} from '../routes/shared.ts';
import {validId} from './receipt.ts';
import {videoDelivery} from './promote.ts';
import type {Ticket} from '../persistence/videos.ts';
import type {Store} from '../store.ts';
import type {Hub} from '../realtime.ts';

export type DeliveryOptions={
  pending:string;
  daemon:VideoUploadStore & {
    abandon(actor:VideoUploadActor,id:string):Promise<void>;
    process(actor:VideoUploadActor,t:Ticket,authorized:(phase:'claim'|'read'|'deliver',signal:AbortSignal)=>Promise<boolean>,signal:AbortSignal):Promise<void>;
  };
  canConvert?:(phase?:'start'|'running')=>boolean;
};
type Decision=Awaited<ReturnType<Store['videoDecision']>>;
const endpoint=/^\/api\/room\/video-uploads\/([a-f0-9-]{36})\/send$/;
function failure(reason:unknown){
  if(reason instanceof RequestError)return reason;
  const code=reason&&typeof reason==='object'&&'code' in reason?reason.code:'';
  if(code==='invalid'||code==='unsupported'||code==='limit')return new RequestError(422,'unsupported_video');
  if(code==='not_found'||code==='gone')return new RequestError(410,'gone');
  if(code==='capacity')return new RequestError(429,'capacity');
  if(code==='conflict')return new RequestError(409,'conflict');
  return new RequestError(503,'busy');
}
function reject(x:Decision):never{
  if(x.state==='unauthorized')throw new RequestError(401,'unauthorized');
  if(x.state==='capacity')throw new RequestError(429,'capacity');
  if(['cancelled','missing','expired','recalled'].includes(x.state))throw new RequestError(410,'gone');
  throw new RequestError(409,'conflict');
}

export function videoRoutes(store:Store,hub:Hub,media:string,{pending,daemon,canConvert}:DeliveryOptions){
  const delivery=videoDelivery(store,pending,media);
  let current:{digest:string;ticket:Ticket;control:AbortController}|undefined;
  let closed=false;
  let cleanup:Promise<void>|undefined;
  function sweep(){
    if(closed||current||cleanup)return;
    cleanup=delivery.reconcile({live:true}).then(result=>{
      if(result.invalid)throw Error('invalid_receipt');
    }).catch(()=>console.error('Pending clip cleanup incomplete.')).finally(()=>{cleanup=undefined;});
  }
  const timer=setInterval(sweep,15*60_000);
  timer.unref();
  const query=(actor:VideoUploadActor,t:Ticket)=>store.videoDecision(actor.digest,t,{kind:'query'});
  const touch=async(actor:VideoUploadActor,x:{id:string;expiresAt:number},guard:VideoUploadGuard)=>{
    await guard.verify();
    if(!await store.refreshVideo(actor.digest,x.id,x.expiresAt))throw new RequestError(410,'gone');
  };
  const staging=createVideoUploadRoutes({
    session:store.session,
    uploads:{
      async begin(actor,input,guard){
        await guard.verify();
        const start=await daemon.begin(actor,input,guard);
        await guard.verify();
        const ticket={id:start.id,requestId:input.requestId};
        const state=await store.videoDecision(actor.digest,ticket,{kind:'begin',expiresAt:start.expiresAt});
        if(state.state!=='waiting'){
          await daemon.abandon(actor,start.id).catch(()=>{});
          reject(state);
        }
        return start;
      },
      async append(actor,id,offset,bytes,hash,guard){
        const result=await daemon.append(actor,id,offset,bytes,hash,guard);
        await touch(actor,result,guard);return result;
      },
      async status(actor,id,guard){
        const result=await daemon.status(actor,id,guard);
        await touch(actor,result,guard);return result;
      }
    },
    async cancel(actor,id,requestId,guard){
      const ticket={id,requestId};
      await guard.verify();
      const prior=await query(actor,ticket);
      if(prior.state!=='waiting'&&prior.state!=='cancelled')reject(prior);
      const result=await store.videoDecision(actor.digest,ticket,{kind:'cancel'});
      if(result.state!=='cancelled')reject(result);
      if(current?.digest===actor.digest && current.ticket.id===id)current.control.abort();
      // Only the durable decision confirms cancellation. Staging cleanup can retry independently.
      await daemon.abandon(actor,id).catch(()=>{});
      sweep();
    }
  });
  const rate={a:{start:0,reads:0,sends:0},b:{start:0,reads:0,sends:0}};
  const route:AuthenticatedRoute=async request=>{
    const {req,res,pathname,url,method}=request;
    const match=endpoint.exec(pathname);
    if(!match)return staging(request);
    const actor=currentActor(request);
    const requestId=req.headers['x-nf-video-request-id'];
    if(!validId(match[1])||typeof requestId!=='string'||!validId(requestId)||url.search||
      (method!=='GET'&&method!=='POST')||req.headers['transfer-encoding']||
      (req.headers['content-length']!==undefined&&req.headers['content-length']!=='0'))
      throw new RequestError(400,'invalid');
    const t={id:match[1],requestId};
    const bucket=rate[actor.id],now=Date.now();
    if(now<bucket.start||now-bucket.start>=60000){bucket.start=now;bucket.reads=0;bucket.sends=0;}
    if(method==='POST'?++bucket.sends>16:++bucket.reads>60)throw new RequestError(429,'busy');
    const respond=(r:Decision)=>{
      if((r.state==='existing'||r.state==='inserted')&&r.seq)
        return json(res,200,{...t,state:'sent',seq:r.seq});
      if(method==='GET'&&['waiting','cancelled','recalled'].includes(r.state))
        return json(res,200,{...t,state:r.state});
      return reject(r);
    };
    const prior=await query(actor,t);
    if(method==='GET'||prior.state!=='waiting')return respond(prior);
    if(current||closed||cleanup)throw new RequestError(503,'busy');
    const control=new AbortController();
    const abort=()=>control.abort();
    const limit=setTimeout(abort,VIDEO_CONVERT_MS+10_000);
    current={digest:actor.digest,ticket:t,control};
    res.once('close',abort);
    req.once('aborted',abort);
    const available=()=>!control.signal.aborted&&!closed&&!res.destroyed;
    const permitted=(phase:'start'|'running')=>{
      if(!available())return false;
      try{return !canConvert||canConvert(phase)===true;}catch{return false;}
    };
    const authorized=async(phase:'claim'|'read'|'deliver',signal:AbortSignal)=>{
      const mode=phase==='claim'?'start':'running';
      if(signal.aborted||!permitted(mode))return false;
      const ok=(await query(actor,t)).state==='waiting';
      return ok&&!signal.aborted&&permitted(mode);
    };
    let monitor:NodeJS.Timeout|undefined;
    try{
      if(!await delivery.hasReceipt(t.id)){
        if(!permitted('start'))throw new RequestError(503,'busy');
        const status=await daemon.status(actor,t.id,{signal:control.signal,async verify(){
          if(!await authorized('claim',control.signal))throw new RequestError(503,'busy');
        }});
        if(!status.ready||status.id!==t.id)throw new RequestError(409,'not_ready');
        if(!permitted('start'))throw new RequestError(503,'busy');
        // Calls and deployments can begin while the worker is between IPC
        // checkpoints. Once admitted, include the worker in the memory budget.
        if(canConvert)monitor=setInterval(()=>{if(!permitted('running'))abort();},250);
        await daemon.process(actor,t,authorized,control.signal);
      }
      if(!permitted('running'))throw new RequestError(503,'busy');
      // Only the first POST that owned the converter may announce a message.
      // A lost DB response after COMMIT takes the same path as a normal insert.
      let outcome:Decision,announce=false;
      try{
        outcome=await delivery.publish(actor.digest,t,control.signal);
        announce=outcome.state==='inserted';
      }catch(error){
        outcome=await query(actor,t);
        if(outcome.state==='waiting')throw error;
        announce=outcome.state==='existing';
      }
      if(announce&&outcome.seq){
        const message=await store.publishedVideo(outcome.seq);
        // A second device might have already recalled it during file cleanup
        // or while the message was read. Never broadcast an old clip snapshot.
        const actual=await query(actor,t);
        if(actual.state!=='existing'||actual.seq!==outcome.seq)return respond(actual);
        if(!message||message.recalled||message.clip?.id!==t.id)throw new RequestError(503,'busy');
        hub.broadcast({type:'message',message});
        void store.push.notify(actor.id==='a'?'b':'a').catch(()=>{});
      }
      return respond(outcome);
    }catch(error){
      const actual=await query(actor,t);
      if(actual.state!=='waiting')return respond(actual);
      throw failure(error);
    }finally{
      clearInterval(monitor);
      current=undefined;
      res.off('close',abort);req.off('aborted',abort);clearTimeout(limit);
    }
  };
  return {route,logout(revoked:Set<string>){if(current&&revoked.has(current.digest))current.control.abort();},
    async close(){closed=true;clearInterval(timer);current?.control.abort();await cleanup;}};
}
