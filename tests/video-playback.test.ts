import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,writeFile,symlink,unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {boot} from './helpers.ts';
import {startChat} from '../apps/server/http.ts';
import {videoRange} from '../apps/server/video/playback.ts';

test('单段与后缀读取有界，忽略复合请求',()=>{
  assert.deepEqual(videoRange('bytes=-20',9),{start:0,end:8});
  assert.deepEqual(videoRange('bytes=4-',9),{start:4,end:8});
  assert.deepEqual(videoRange('bytes=0-1',9),{start:0,end:1});
  for(const value of ['bytes=-0','bytes=-','bytes=1-0','bytes=9-','bytes=1.5-'])assert.equal(videoRange(value,9),'invalid');
  for(const value of ['bytes=1-2,4-6','lines=1-2'])assert.equal(videoRange(value,9),undefined);
});

test('受保护的分段视频，预览，撤回前后和不可信介质',async t=>{
 const app=await boot();
 const id=randomUUID(),path='/api/room/videos/'+id;
 const video={key:'a'.repeat(48)+'.mp4',bytes:10},cover={key:'b'.repeat(48)+'.jpg',bytes:3};
 await mkdir(app.mediaRoot,{recursive:true});
 const file=join(app.mediaRoot,video.key);
 await writeFile(file,'0123456789');
 await writeFile(join(app.mediaRoot,cover.key),'pic');
 let allow=100;
 const site=await startChat(app.store(),app.media,new Map(),{port:0,videoAccess:async(digest,mid)=>
   digest && mid===id && --allow>=0 ? {video,cover}:undefined});
 t.after(async()=>{await site.close();await app.cleanup()});
 const cookie=await app.login(app.accounts[0]);
 const call=(headers:Record<string,string>={},tail='',method='GET')=>fetch(site.origin+path+tail,{method,headers:{cookie,...headers}});
 assert.equal((await call({cookie:''})).status,401);
 assert.equal((await call({origin:'https://example.invalid'},'','HEAD')).status,403);
 assert.equal((await call({'x-nf-member':'unknown'})).status,401);
 assert.equal((await fetch(app.origin+path,{headers:{cookie}})).status,404);
 const head=await call({range:'bytes=0-1'},'','HEAD');
 assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),'10');assert.equal(await head.text(),'');
 const pic=await call({},'/cover');
 assert.equal(pic.headers.get('content-type'),'image/jpeg');assert.equal(await pic.text(),'pic');
 for(const [range,start,end] of [['bytes=0-1',0,1],['bytes=7-999',7,9],['bytes=-2',8,9]] as const){
   const res=await call({range});assert.equal(res.status,206);
   assert.equal(res.headers.get('content-range'),'bytes '+start+'-'+end+'/10');
   assert.equal(res.headers.get('cache-control'),'private, no-store');
   assert.equal(await res.text(),'0123456789'.slice(start,end+1));
 }
 const past=await call({range:'bytes=11-'});
 assert.equal(past.status,416);assert.equal(past.headers.get('content-range'),'bytes */10');
 const stale=await call({range:'bytes=0-1','if-range':'"previous"'});
 assert.equal(stale.status,200);assert.equal(await stale.text(),'0123456789');
 allow=1;assert.equal((await call()).status,404);
 assert.equal((await call({range:'bytes=12-'})).status,404);
 allow=100;video.bytes=11;assert.equal((await call()).status,404);
 await unlink(file);assert.equal((await call()).status,404);
 video.bytes=3;await symlink(join(app.mediaRoot,cover.key),file);
 assert.equal((await call()).status,404);
 await unlink(file);video.bytes=12*1024*1024;await writeFile(file,Buffer.alloc(video.bytes));
 const stream=await call();assert.equal(stream.status,200);
 site.stopVideo(id);await assert.rejects(stream.arrayBuffer());
 const retry=await call({range:'bytes=1-2'});assert.equal(retry.status,206);
 assert.equal((await retry.arrayBuffer()).byteLength,2);
});
