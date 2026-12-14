import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import { PAGE_SIZE, type Message } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

const path='me/ideas';
const add={marked:true,ideaRevision:0},remove={marked:false,ideaRevision:1};
const empty={items:[],more:false};

test('改进建议只同步本人，不改变收藏、珍藏或聊天。冲突与换号不能代写，撤回双边清理',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const b2=await app.login(app.accounts[1]);
  const put=(cookie:string,input:unknown)=>app.call(path+'/1',{cookie,method:'PUT',input});
  const list=(cookie:string)=>app.call(path,{cookie});
  assert.equal((await list('')).status,401);
  assert.equal((await put('',add)).status,401);
  assert.equal((await put(b,add)).status,404);
  const message=await app.call('room/messages',{cookie:a,method:'POST',
    input:{clientMessageId:crypto.randomUUID(),body:'合成建议',replyPolicy:'human-only'}});
  assert.equal(message.status,201);
  const {seq,createdAt,body,bodyType,speakerId,origin}=message.body as Message;
  const marked={seq,marked:true,ideaRevision:1};
  const entry={...marked,createdAt,body,bodyType,speakerId,origin};
  for(const input of [{...add,id:'b'},{...add,body},{marked:true},{...add,marked:1},
    {...add,ideaRevision:0.5},{...add,ideaRevision:-1},null]) assert.equal((await put(a,input)).status,400);
  for(const query of ['?before_seq=0','?before_seq=1&before_seq=2','?member=b','/1?member=b','/0'])
    assert.equal((await app.call(path+query,{cookie:a})).status,400);
  for(const method of ['GET','PUT']){
    const stale=await fetch(app.origin+'/api/'+path+'/1',{method,headers:{
      Cookie:b,Origin:app.origin,'X-NF-Member':'a','Content-Type':'application/json'},
      body:method==='PUT'?JSON.stringify(add):undefined});
    assert.equal(stale.status,401);
  }
  const star=await app.call('me/favorites/1',{cookie:b,method:'PUT',input:{favorite:true}});
  assert.equal(star.status,200);
  assert.equal((await app.call('room/treasures/1',{cookie:b,method:'PUT',input:{shared:true,treasureRevision:0}})).status,200);
  const history=await app.store().history(null,null),treasures=await app.store().treasures('b',null);
  assert.deepEqual((await list(b)).body,empty);
  const owner=app.connect(b),second=app.connect(b2),peer=app.connect(a);
  await Promise.all([owner.open(),second.open(),peer.open()]);
  try {
    const pair=await Promise.all([put(b,add),put(b2,add)]);
    for(const result of pair) assert.deepEqual(result.body,marked);
    for(const socket of [owner,second]) assert.deepEqual(await socket.next(e=>e.type==='ideas'),{type:'ideas'});
    for(const socket of [owner,second,peer])
      await assert.rejects(socket.next(e=>['ideas','favorite','treasures','message'].includes(e.type),100),/timed out/);
  } finally { await Promise.all([owner.close(),second.close(),peer.close()]); }
  const visible=await list(b);
  assert.equal(visible.headers.get('cache-control'),'no-store');
  assert.deepEqual(visible.body,{items:[entry],more:false});
  assert.deepEqual((await list(a)).body,empty);
  assert.deepEqual((await app.call(path+'/1',{cookie:a})).body,{seq,marked:false,ideaRevision:0});
  assert.deepEqual((await put(a,add)).body,marked);
  assert.deepEqual((await put(b2,remove)).body,{seq,marked:false,ideaRevision:2});
  assert.equal((await put(b,add)).status,409);
  assert.deepEqual((await list(b)).body,empty);
  assert.deepEqual((await list(a)).body,{items:[entry],more:false});
  assert.deepEqual(await app.store().favoriteStatus('b',[1]),[1]);
  assert.deepEqual(await app.store().favoriteStatus('a',[1]),[]);
  assert.deepEqual(await app.store().history(null,null),history);
  assert.deepEqual(await app.store().treasures('b',null),treasures);
  await app.restart();
  assert.equal((await put(b,add)).status,409);
  assert.deepEqual((await put(b,{...add,ideaRevision:2})).body,{...marked,ideaRevision:3});
  assert.equal((await put(b2,remove)).status,409);
  assert.equal((await app.call('room/messages/1',{cookie:a,method:'DELETE'})).status,200);
  for(const cookie of [a,b]){
    assert.deepEqual((await list(cookie)).body,empty);
    assert.equal((await app.call(path+'/1',{cookie})).status,404);
    assert.equal((await put(cookie,add)).status,404);
  }
  assert.equal((await app.call('session',{cookie:a,method:'DELETE'})).status,200);
  assert.equal((await put(a,add)).status,401);
});

test('改进建议按原消息分页，恢复保留两侧修订，损坏或撤回行混入标记时拒绝恢复',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const db=app.store(),digest=tokenDigest((await db.pair('a',true)).token);
  for(let i=1;i<=PAGE_SIZE+2;i++){
    await db.write(digest,crypto.randomUUID(),{text:'合'.repeat(300)+i,attachmentId:null,replyPolicy:'human-only'});
    assert.equal(typeof await db.changeIdea(digest,i,add),'object');
  }
  await db.changeIdea(digest,1,remove);
  await db.changeIdea(tokenDigest((await db.pair('b',true)).token),2,add);
  const page=await db.ideas('a',null);
  assert.equal(page.items.length,PAGE_SIZE);
  assert.equal(page.more,true);
  assert.equal(page.items[0].seq,PAGE_SIZE+2);
  assert.equal(page.items[0].body?.length,160);
  const tail=await db.ideas('a',page.items.at(-1)!.seq);
  assert.equal(tail.more,false);
  assert.deepEqual(tail.items.map(item=>item.seq),[2]);
  const root=join(app.dir,'ideas'),dest=join(app.dir,'restored');
  await mkdir(root);
  await db.snapshot(app.mediaRoot,root);
  const file=join(root,'room.jsonl'),raw=await readFile(file,'utf8');
  assert.equal(raw.split('{"requires":"private-ideas-v1"}').length,2);
  await restore(root,dest);
  const restored=await openStore(join(dest,'db'));
  try{
    assert.deepEqual(await restored.ideas('a',null),page);
    assert.deepEqual(await restored.ideas('b',null),await db.ideas('b',null));
    assert.deepEqual(await restored.ideaState('a',1),{seq:1,marked:false,ideaRevision:2});
    assert.equal(await restored.changeIdea(digest,2,remove),'unauthorized');
  } finally { await restored.close(); }
  for(const [i,invalid] of [raw.replace('"idea_revision_a":2','"idea_revision_a":0'),
    raw.replace('"idea_revision_b":1','"bad_column":1'),raw.replace('"recalled":false','"recalled":true'),
    raw.replaceAll(/"idea_revision_([ab])":\d+/g,'"idea_revision_$1":null')].entries()){
    assert.notEqual(invalid,raw);
    await writeFile(file,invalid);
    await assert.rejects(restore(root,join(app.dir,'invalid'+i)));
  }
});
