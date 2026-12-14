import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import { PAGE_SIZE, type Message } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

const path='room/treasures';
const add={shared:true,treasureRevision:0},remove={shared:false,treasureRevision:1};
const empty={items:[],more:false};

test('个人收藏不会分享，双人珍藏分别确认、重试与移出，撤回后拒绝旧请求',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const a2=await app.login(app.accounts[0]);
  const put=(cookie:string,input:unknown)=>app.call(path+'/1',{cookie,method:'PUT',input});
  const list=(cookie:string)=>app.call(path,{cookie});
  assert.equal((await list('')).status,401);
  assert.equal((await put('',add)).status,401);
  assert.equal((await put(a,add)).status,404);
  const message=await app.call('room/messages',{cookie:a,method:'POST',
    input:{clientMessageId:crypto.randomUUID(),body:'合成片段',replyPolicy:'human-only'}});
  assert.equal(message.status,201);
  const {seq,createdAt,body,bodyType,speakerId,origin}=message.body as Message;
  const entry={seq,createdAt,body,bodyType,speakerId,origin};
  for(const input of [{...add,id:'b'},{...add,favorite:true},{shared:true},{...add,shared:1},
    {...add,treasureRevision:0.5},{...add,treasureRevision:-1},null]) assert.equal((await put(a,input)).status,400);
  for(const query of ['?before_seq=0','?before_seq=1&before_seq=2','?favorite=1'])
    assert.equal((await app.call(path+query,{cookie:a})).status,400);
  const stale=await fetch(app.origin+'/api/'+path+'/1',{method:'PUT',headers:{
    Cookie:b,Origin:app.origin,'X-NF-Member':'a','Content-Type':'application/json'},body:JSON.stringify(add)});
  assert.equal(stale.status,401);
  const owner=app.connect(b),peer=app.connect(a);
  await Promise.all([owner.open(),peer.open()]);
  try {
    const star=await app.call('me/favorites/1',{cookie:b,method:'PUT',input:{favorite:true}});
    assert.equal(star.status,200);
    assert.deepEqual(await owner.next(e=>e.type==='favorite'),{type:'favorite',favorite:true,seq});
    await assert.rejects(peer.next(e=>e.type==='favorite'||e.type==='treasures',100),/timed out/);
    assert.deepEqual((await list(a)).body,empty);
    assert.deepEqual((await app.call(path+'/1',{cookie:a})).body,{seq,sharedBy:[],treasureRevision:0});
    const pair=await Promise.all([put(b,add),put(b,add)]);
    for(const result of pair) assert.deepEqual(result.body,{seq,sharedBy:['b'],treasureRevision:1});
    for(const socket of [owner,peer]){
      assert.deepEqual(await socket.next(e=>e.type==='treasures'),{type:'treasures'});
      await assert.rejects(socket.next(e=>e.type==='treasures',80),/timed out/);
    }
  } finally { await Promise.all([owner.close(),peer.close()]); }
  const visible=await list(a);
  assert.equal(visible.headers.get('cache-control'),'no-store');
  assert.deepEqual(visible.body,{items:[{...entry,sharedBy:['b'],treasureRevision:0}],more:false});
  assert.deepEqual((await put(a,{shared:false,treasureRevision:0})).body,{seq,sharedBy:['b'],treasureRevision:0});
  assert.deepEqual((await put(a,add)).body,{seq,sharedBy:['a','b'],treasureRevision:1});
  assert.deepEqual((await list(b)).body,{items:[{...entry,sharedBy:['a','b'],treasureRevision:1}],more:false});
  assert.deepEqual((await put(a2,remove)).body,{seq,sharedBy:['b'],treasureRevision:2});
  assert.equal((await put(a,add)).status,409);
  assert.deepEqual((await put(b,remove)).body,{seq,sharedBy:[],treasureRevision:2});
  assert.deepEqual((await list(b)).body,empty);
  assert.deepEqual(await app.store().favoriteStatus('b',[1]),[1]);
  assert.deepEqual(await app.store().favoriteStatus('a',[1]),[]);
  assert.equal((await app.store().history(null,null)).messages[0].body,body);
  await app.restart();
  assert.equal((await put(a,add)).status,409);
  const both=await Promise.all([a,b].map(cookie=>put(cookie,{...add,treasureRevision:2})));
  assert.deepEqual(both.map(result=>result.status),[200,200]);
  assert.deepEqual((await list(b)).body,{items:[{...entry,sharedBy:['a','b'],treasureRevision:3}],more:false});
  assert.equal((await put(a2,remove)).status,409);
  assert.equal((await app.call('room/messages/1',{cookie:a,method:'DELETE'})).status,200);
  assert.deepEqual((await list(b)).body,empty);
  assert.equal((await app.call(path+'/1',{cookie:b})).status,404);
  assert.equal((await put(b,add)).status,404);
  assert.equal((await app.call('session',{cookie:a,method:'DELETE'})).status,200);
  assert.equal((await put(a,add)).status,401);
});

test('共同珍藏按原消息分页，快照恢复含移出版本，拒绝伪造分享人',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const db=app.store(),digest=tokenDigest((await db.pair('a',true)).token);
  for(let i=1;i<=PAGE_SIZE+2;i++){
    await db.write(digest,crypto.randomUUID(),{text:'合'.repeat(300)+i,attachmentId:null,replyPolicy:'human-only'});
    assert.equal(typeof await db.changeTreasure(digest,i,add),'object');
  }
  await db.changeTreasure(digest,1,remove);
  const page=await db.treasures('a',null);
  assert.equal(page.items.length,PAGE_SIZE);
  assert.equal(page.more,true);
  assert.equal(page.items[0].seq,PAGE_SIZE+2);
  assert.equal(page.items[0].body?.length,240);
  const tail=await db.treasures('a',page.items.at(-1)!.seq);
  assert.equal(tail.more,false);
  assert.deepEqual(tail.items.map(item=>item.seq),[2]);
  const root=join(app.dir,'share'),dest=join(app.dir,'restored');
  await mkdir(root);
  await db.snapshot(app.mediaRoot,root);
  const file=join(root,'room.jsonl'),raw=await readFile(file,'utf8');
  assert.equal(raw.split('{"requires":"treasures-v1"}').length,2);
  await restore(root,dest);
  const restored=await openStore(join(dest,'db'));
  try{
    assert.deepEqual(await restored.treasures('a',null),page);
    assert.deepEqual(await restored.treasureState('a',1),{seq:1,sharedBy:[],treasureRevision:2});
  } finally { await restored.close(); }
  const invalid=raw.replace('"treasures":{"a":','"treasures":{"c":');
  assert.notEqual(invalid,raw);
  await writeFile(file,invalid);
  await assert.rejects(restore(root,join(app.dir,'invalid')));
  const inconsistent=raw.replace('"shared":false','"shared":true');
  assert.notEqual(inconsistent,raw);
  await writeFile(file,inconsistent);
  await assert.rejects(restore(root,join(app.dir,'inconsistent')));
});
