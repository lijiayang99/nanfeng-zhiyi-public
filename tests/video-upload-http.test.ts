import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as nodeRequest } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { tmpdir } from 'node:os';
import {openVideoUploads} from '../apps/server/video/uploads.ts';
import { tokenOf } from '../apps/server/routes/session.ts';
import { json, RequestError } from '../apps/server/routes/shared.ts';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { createVideoUploadRoutes, videoUploadScope, type VideoUploadActor, type VideoUploadStore } from '../apps/server/video/upload-route.ts';
import { createVideoUpload, VideoUploadError } from '../apps/web/application/videoUpload.ts';
import { createVideoUploadHttpTransport } from '../apps/web/application/videoUploadHttp.ts';
import { VIDEO_CHUNK_BYTES as CHUNK, type VideoUploadStart } from '../packages/contracts/video-upload.ts';

const path='/api/room/video-uploads';
const sha=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex');
const fault=(code:string,offset?:number)=>Object.assign(new Error(code),{code,offset});
type Stage=VideoUploadStore&{abandon(actor:VideoUploadActor,id:string):void; close?():void};

function memoryStage():Stage {
  type Entry={actor:string;start:VideoUploadStart;id:string;data:Buffer[];offset:number;closed:boolean};
  const uploads=new Map<string,Entry>();
  function key(actor:VideoUploadActor){return actor.id+':'+actor.digest;}
  function lookup(actor:VideoUploadActor,id:string,closed=false){
    const value=uploads.get(id);
    if(!value||value.actor!==key(actor))throw fault('not_found');
    if(value.closed&&!closed)throw fault('gone');
    return value;
  }
  const progress=({id,offset,start:{bytes}}:Entry)=>({id,offset,bytes,ready:offset===bytes,expiresAt:Date.now()+30000});
  return {
    begin(actor,start){
      const existing=[...uploads.values()].find(row=>row.actor===key(actor)&&row.start.requestId===start.requestId);
      if(existing){
        if(existing.closed)throw fault('gone');
        if(existing.start.bytes!==start.bytes||existing.start.sha256!==start.sha256)throw fault('conflict',existing.offset);
        return progress(existing);
      }
      const row={actor:key(actor),start,id:randomUUID(),data:[],offset:0,closed:false};
      uploads.set(row.id,row);
      return progress(row);
    },
    status(actor,id){return progress(lookup(actor,id));},
    append(actor,id,offset,data,hash){
      const row=lookup(actor,id);
      if(offset>row.offset)throw fault('conflict',row.offset);
      if(sha(data)!==hash)throw fault('checksum',row.offset);
      if(offset<row.offset){
        if(!row.data[offset/CHUNK]?.equals(data))throw fault('conflict',row.offset);
        return progress(row);
      }
      if(data.length!==Math.min(CHUNK,row.start.bytes-offset))throw fault('invalid',row.offset);
      const next=offset+data.length;
      if(next===row.start.bytes&&sha(Buffer.concat([...row.data,data]))!==row.start.sha256)throw fault('checksum',row.offset);
      row.data.push(Buffer.from(data));
      row.offset=next;
      return progress(row);
    },
    abandon(actor,id){const row=lookup(actor,id,true);row.closed=true;row.data.length=0;},
  };
}

type Member='a'|'b';
type Login={id:Member;token:string;digest:string;scope:string};
type Options={requestsPerMinute?:number;cancelsPerMinute?:number;deadlineMs?:number;realStage?:boolean};

async function fixture(t:TestContext,options:Options={}) {
  const store=await openStore();
  await store.seedDemo();
  let staging=memoryStage();
  let scratch:string|undefined;
  if(options.realStage){
    scratch=await mkdtemp(join(tmpdir(),'nf-video-route-'));
    const stateDirectory=join(scratch,'state'),stagingDirectory=join(scratch,'staging');
    for(const dir of [stateDirectory,stagingDirectory])await mkdir(dir,{mode:0o700});
    staging=openVideoUploads({stateDirectory,stagingDirectory});
  }
  let origin='',clock=1000;
  const writes:number[]=[], readIds:string[]=[], cancels:{id:string;requestId:string}[]=[];
  const registry=new Map<string,{owner:string;requestId:string}>();
  let authorization:(()=>void)|undefined;
  let readGate:((id:string)=>Promise<void>)|undefined;
  const route=createVideoUploadRoutes({
    uploads:{
      async begin(actor,input,guard){
        const result=await staging.begin(actor,input,guard);
        registry.set(result.id,{owner:actor.digest,requestId:input.requestId});
        return result;
      },
      async status(actor,id,guard){
        readIds.push(id);
        const result=await staging.status(actor,id,guard);
        await readGate?.(id);
        return result;
      },
      append(actor,id,offset,data,hash,guard){writes.push(offset);return staging.append(actor,id,offset,data,hash,guard);},
    },
    async session(digest){const fresh=await store.session(digest);authorization?.();return fresh;},
    async cancel(actor,id,requestId,guard){
      await guard.verify();
      cancels.push({id,requestId});
      const found=registry.get(id);
      if(found?.owner!==actor.digest)throw fault('not_found');
      if(found.requestId!==requestId)throw fault('conflict');
      staging.abandon(actor,id);
    },
    now:()=>clock,requestsPerMinute:options.requestsPerMinute,cancelsPerMinute:options.cancelsPerMinute,deadlineMs:options.deadlineMs,
  });
  const server=createServer((req,res)=>void (async()=>{
    if(req.headers.host!==new URL(origin).host||(req.method!=='GET'||req.headers.origin!==undefined)&&req.headers.origin!==origin)
      throw new RequestError(403,'invalid_origin');
    const token=tokenOf(req);
    if(!token)throw new RequestError(401,'unauthorized');
    const digest=tokenDigest(token),session=await store.session(digest);
    if(!session)throw new RequestError(401,'unauthorized');
    const url=new URL(req.url!,origin);
    if(!await route({req,res,url,pathname:url.pathname,method:req.method,token,digest,session}))throw new RequestError(404,'not_found');
  })().catch(error=>{
    if(!res.destroyed&&!res.headersSent)json(res,error instanceof RequestError?error.status:500,{error:error instanceof RequestError?error.code:'test_internal'});
  }));
  server.listen(0,'127.0.0.1');
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise<void>(done=>server.close(()=>done()));
    staging.close?.();
    await store.close();
    if(scratch)await rm(scratch,{recursive:true,force:true});
  });
  await once(server,'listening');
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  origin='http://127.0.0.1:'+address.port;

  async function login(id:Member):Promise<Login>{
    const {token}=await store.pair(id,true);
    return {id,token,digest:tokenDigest(token),scope:videoUploadScope(token,id)};
  }
  function headers(actor:Login,extra?:HeadersInit){
    const all=new Headers({'Cookie':'__Host-nanfeng_session='+actor.token,'Origin':origin,'X-NF-Member':actor.id,'X-NF-Video-Scope':actor.scope});
    new Headers(extra).forEach((value,key)=>all.set(key,value));
    return all;
  }
  const call=(suffix:string,actor:Login,init:RequestInit={})=>fetch(origin+path+suffix,{...init,headers:headers(actor,init.headers)});
  const begin=(actor:Login,data:Uint8Array,requestId=randomUUID())=>call('',actor,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({requestId,bytes:data.length,sha256:sha(data)})});
  function partial(actor:Login,id:string,data:Buffer){
    const requestHeaders=Object.fromEntries(headers(actor,{'Content-Type':'application/octet-stream','Content-Length':String(data.length),
      'X-NF-Video-Chunk-SHA256':sha(data)}));
    const req=nodeRequest(origin+path+'/'+id+'/parts/0',{method:'PUT',headers:requestHeaders});
    const response=new Promise<{status:number;body:unknown}>((resolve,reject)=>{
      req.once('error',reject);
      req.once('response',res=>{const chunks:Buffer[]=[];
        res.on('data',(chunk:Buffer)=>chunks.push(chunk));res.once('error',reject);
        res.once('end',()=>resolve({status:res.statusCode!,body:JSON.parse(Buffer.concat(chunks).toString())}));
      });
    });
    req.write(data.subarray(0,1));
    return {response,finish:()=>req.end(data.subarray(1))};
  }
  return {origin,login,call,begin,partial,headers,writes,readIds,cancels,store,
    watchAuth(next:()=>void){authorization=next;},gateRead(next:(id:string)=>Promise<void>){readGate=next;},advance(ms:number){clock+=ms;}};
}

test('本机真实 HTTP + 客户端复用原请求号，丢失成功回执后补查并调用权威取消',async t=>{
  const host=await fixture(t,{realStage:true}), a=await host.login('a');
  let dropped=false;
  const transport=createVideoUploadHttpTransport({memberId:a.id,scope:a.scope,fetcher:async(input,init)=>{
    const headers=host.headers(a,init?.headers);
    const response=await fetch(host.origin+input,{...init,headers});
    if(!dropped&&init?.method==='PUT'&&String(input).endsWith('/parts/0')){
      dropped=true;
      assert.equal(response.status,200);
      await response.arrayBuffer();
      throw new TypeError('synthetic lost receipt after commit');
    }
    return response;
  }});
  const upload=createVideoUpload(transport,new AbortController().signal);
  const file=new Blob([Buffer.alloc(CHUNK,11),Buffer.of(1,3,5)]);
  const ready=await upload.send(file);
  assert.ok(dropped&&ready.ready);
  assert.equal(ready.offset,file.size);
  assert.deepEqual(host.writes,[0,CHUNK]);
  assert.deepEqual(host.readIds,[ready.id]);
  const requestId=transport.getRequestId();
  assert.ok(requestId);
  assert.notEqual(requestId,ready.id);
  const status=await host.call('/'+ready.id,a);
  assert.equal(status.headers.get('cache-control'),'no-store');
  assert.deepEqual(Object.keys(await status.json() as object).sort(),['bytes','expiresAt','id','offset','ready']);
  assert.equal(await upload.cancel(),'cancelled');
  assert.deepEqual(host.cancels,[{id:ready.id,requestId}]);
  assert.equal((await host.call('/'+ready.id,a)).status,404);
});

test('缺成员头、错来源、同成员换 Cookie、跨账号和其他登录都不得接续',async t=>{
  const host=await fixture(t), a=await host.login('a'), nextA=await host.login('a'), b=await host.login('b');
  const {id}=await (await host.begin(a,Buffer.of(1))).json() as {id:string};
  const get='/'+id;
  const missing=host.headers(a);missing.delete('x-nf-member');
  assert.equal((await fetch(host.origin+path+get,{headers:missing})).status,401);
  assert.equal((await host.call(get,a,{headers:{'Origin':'http://127.0.0.1:1'}})).status,403);
  assert.equal((await host.call(get,a,{headers:{'X-NF-Member':'b'}})).status,401);
  assert.equal((await host.call(get,nextA,{headers:{'X-NF-Video-Scope':a.scope}})).status,401);
  const transport=createVideoUploadHttpTransport({memberId:a.id,scope:a.scope,fetcher:(input,init)=>fetch(host.origin+input,{
    ...init,headers:host.headers(nextA,init?.headers),
  })});
  await assert.rejects(transport.status(id,new AbortController().signal),error=>error instanceof VideoUploadError&&error.code==='unauthorized');
  for(const actor of [nextA,b]) {
    const rejected=await host.call(get,actor);
    assert.equal(rejected.status,404);
    assert.deepEqual(await rejected.json(),{error:'not_found'});
  }
  assert.equal((await host.call(get,a)).status,200);
});

test('分片读到一半撤销旧会话后不会写入，后台迟到状态回执不会泄露给过期连接',async t=>{
  const host=await fixture(t), a=await host.login('a'), copy=await host.login('a');
  const data=Buffer.alloc(CHUNK,16), {id}=await (await host.begin(a,data)).json() as {id:string};
  const first=Promise.withResolvers<void>();
  host.watchAuth(first.resolve);
  const pending=host.partial(a,id,data);
  await first.promise;
  await host.store.signOut(a.digest);
  pending.finish();
  assert.deepEqual(await pending.response,{status:401,body:{error:'unauthorized'}});
  assert.deepEqual(host.writes,[]);

  const second=await (await host.begin(copy,Buffer.of(7))).json() as {id:string};
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  host.gateRead(async()=>{entered.resolve();await release.promise;});
  const read=host.call('/'+second.id,copy);
  await entered.promise;
  await host.store.signOut(copy.digest);
  release.resolve();
  const receipt=await read;
  assert.equal(receipt.status,401);
  assert.deepEqual(await receipt.json(),{error:'unauthorized'});
});

test('满片大小、摘要、冲突和取消编号在真实 HTTP 上返回有限字段',async t=>{
  const host=await fixture(t), a=await host.login('a');
  const data=Buffer.alloc(CHUNK+1,19), requestId=randomUUID();
  const {id}=await (await host.begin(a,data,requestId)).json() as {id:string};
  const update=(offset:number,body:Buffer,hash=sha(body))=>host.call('/'+id+'/parts/'+offset,a,{
    method:'PUT',body:new Uint8Array(body),headers:{'Content-Type':'application/octet-stream','X-NF-Video-Chunk-SHA256':hash},
  });
  assert.equal((await update(0,data)).status,413);
  assert.equal((await update(1,Buffer.of(1))).status,400);
  assert.equal((await update(0,Buffer.of(1),'bad')).status,400);
  assert.deepEqual(host.writes,[]);
  const ahead=await update(CHUNK,Buffer.of(19));
  assert.equal(ahead.status,409);
  assert.deepEqual(await ahead.json(),{error:'conflict'});
  const bad=await update(0,Buffer.alloc(CHUNK,19),'0'.repeat(64));
  assert.equal(bad.status,422);
  assert.deepEqual(await bad.json(),{error:'checksum'});
  assert.equal(((await (await host.call('/'+id,a)).json()) as {offset:number}).offset,0);
  assert.equal((await host.call('/'+id,a,{method:'DELETE'})).status,400);
  assert.equal((await host.call('/'+id,a,{method:'DELETE',headers:{'X-NF-Video-Request-Id':randomUUID()}})).status,409);
  assert.equal((await host.call('/'+id,a,{method:'DELETE',headers:{'X-NF-Video-Request-Id':requestId}})).status,204);
});

test('同成员多会话共享速率和并发限制，取消保留独立名额',async t=>{
  const host=await fixture(t,{requestsPerMinute:3,cancelsPerMinute:1}), a=await host.login('a'), same=await host.login('a');
  const data=Buffer.alloc(CHUNK,33), requestId=randomUUID();
  const {id}=await (await host.begin(a,data,requestId)).json() as {id:string};
  const initial=Promise.withResolvers<void>();
  host.watchAuth(initial.resolve);
  const pending=host.partial(a,id,data);
  await initial.promise;
  const busy=await host.call('/'+id+'/parts/0',same,{method:'PUT',body:Buffer.of(1),
    headers:{'Content-Type':'application/octet-stream','X-NF-Video-Chunk-SHA256':sha(Buffer.of(1))}});
  assert.equal(busy.status,429);
  assert.deepEqual(await busy.json(),{error:'busy'});
  assert.equal((await host.call('/'+id,a)).status,200);
  assert.equal((await host.call('/'+id,a)).status,429);
  const cancel=()=>host.call('/'+id,a,{method:'DELETE',headers:{'X-NF-Video-Request-Id':requestId}});
  assert.equal((await cancel()).status,204);
  assert.equal((await cancel()).status,429);
  pending.finish();
  assert.deepEqual(await pending.response,{status:404,body:{error:'gone'}});
  host.advance(60000);
  assert.equal((await cancel()).status,204);
});
