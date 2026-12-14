import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './helpers.ts';
import {connectVideoDaemon} from '../apps/server/video/daemon.ts';
import {createVideoUploadHttpTransport} from '../apps/web/application/videoUploadHttp.ts';
import {createVideoUpload} from '../apps/web/application/videoUpload.ts';

test('本机独立服务与聊天 API 真实交接，分片、封面、权限、丢回执及重启撤回',{timeout:45000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'nf-http-'));
 const [staging,work,pending,sockets]=['s','w','p','r'].map(name=>join(root,name));
 for(const d of [staging,work,pending,sockets])await mkdir(d,{mode:0o700});
 const socket=join(sockets,'v');
 const daemon=connectVideoDaemon(socket);
 const app=await boot({delivery:{pending,daemon}});
 const proc=spawn(process.execPath,[resolve('apps/server/video/daemon-service.ts'),app.dir,staging,work,pending,socket],
  {cwd:root,env:{PATH:'/usr/bin',LANG:'C',TMPDIR:root,HOME:root},stdio:['ignore','pipe','ignore']});
 const closed=once(proc,'close');
 t.after(async()=>{
   await app.cleanup();
   if(proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGTERM');
   await closed;
   await rm(root,{recursive:true});
 });
 assert.equal(await Promise.race([closed.then(()=>''),once(proc.stdout,'data').then(([data])=>String(data).trim())]),'Video daemon ready.');
 const sample=join(root,'synthetic.mp4');
 execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=6',
   '-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=6','-c:v','libx264','-preset','ultrafast',
   '-threads','1','-c:a','aac',sample],{timeout:15000});
 const [user,peer]=await Promise.all(app.accounts.map(app.login));
 const scope=((await app.call('room',{cookie:user})).body as {videoScope:string}).videoScope;
 let lost=false;
 const transport=createVideoUploadHttpTransport({scope,memberId:'a',fetcher:async(url,init)=>{
   const headers=new Headers(init?.headers);headers.set('cookie',user);headers.set('origin',app.origin);
   const response=await fetch(app.origin+url,{...init,headers});
   if(!lost&&init?.method==='PUT'&&response.ok){
     lost=true;await response.arrayBuffer();throw TypeError('dropped response');
   }
   return response;
 }});
 const {id}=await createVideoUpload(transport,new AbortController().signal).send(new Blob([await readFile(sample)]));
 assert.ok(lost);
 const requestId=transport.getRequestId()!;
 const endpoint=app.origin+'/api/room/video-uploads/'+id+'/send';
 const send=()=>fetch(endpoint,{method:'POST',headers:{cookie:user,origin:app.origin,
   'X-NF-Member':'a','X-NF-Video-Scope':scope,'X-NF-Video-Request-Id':requestId}});
 const expected={id,requestId,state:'sent',seq:1};
 assert.deepEqual(await (await send()).json(),expected);
 assert.deepEqual(await readdir(pending),[]);
 assert.deepEqual(await readdir(work),[]);
 proc.kill('SIGTERM');assert.equal((await closed)[0],0);
 await app.restart();
 assert.deepEqual(await (await send()).json(),expected);
 const clips=(await app.store().history(null,null,'b')).messages;
 assert.equal(clips.length,1);
 assert.equal(clips[0].clip?.id,id);
 assert.equal((await app.call('room/videos/'+id)).status,401);
 for(const tail of ['','/cover']){
   const r=await app.call('room/videos/'+id+tail,{cookie:peer});
   assert.equal(r.status,200);
   assert.ok(Buffer.isBuffer(r.body)&&r.body.length>500);
 }
 assert.equal((await app.call('room/messages/1',{cookie:user,method:'DELETE'})).status,200);
 assert.equal((await send()).status,410);
 assert.deepEqual(await readdir(app.mediaRoot),[]);
});
