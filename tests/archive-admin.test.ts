import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { once } from 'node:events';
import { archiveSocket } from '../apps/server/archive-admin.ts';
import { openStore } from '../apps/server/store.ts';

test('历史管理仅用私有套接字，重试不增行，核数后可按批隐藏，错误不回显',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'nf-archive-'));
 const path=join(dir,'admin.sock');
 const store=await openStore();
 await store.seedDemo();
 const server=archiveSocket(path,store);
 t.after(async()=>{server.close();await store.close();await rm(dir,{recursive:true,force:true});});
 await once(server,'listening');
 const exchange=(data:string)=>new Promise<any>((ok,fail)=>{
   let body='';
   const c=connect(path,()=>c.end(data));
   c.setEncoding('utf8');
   c.on('error',fail);
   c.on('data',s=>{body+=s;});
   c.once('end',()=>{try {ok(JSON.parse(body));}catch{fail(Error('invalid response'));}});
 });
 const batch='a'.repeat(64);
 const submit=(action:string,extra={})=>exchange(JSON.stringify({action,batch,...extra}));
 const entry={id:'f'.repeat(64),speakerId:'b',at:Date.UTC(2025,1,12,7),ordinal:1,text:'合成历史',image:null,showTime:true};
 assert.deepEqual(await exchange('错误内容'),{error:'rejected'});
 assert.deepEqual(await submit('append',{entries:[entry]}),{inserted:1,existing:0});
 assert.deepEqual(await submit('append',{entries:[entry]}),{inserted:0,existing:1});
 assert.deepEqual(await submit('append',{entries:[{...entry,text:'冲突内容'}]}),{error:'rejected'});
 assert.deepEqual(await submit('hide'),{error:'rejected'});
 assert.deepEqual(await submit('status'),{total:1,visible:1});
 assert.deepEqual(await submit('hide',{confirm:batch}),{result:'hidden'});
 assert.deepEqual(await submit('status'),{total:1,visible:0});
 assert.equal((await store.history(null,null)).messages.length,0);
});
