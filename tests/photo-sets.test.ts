import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir,readFile,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {openStore,tokenDigest} from '../apps/server/store.ts';
import {restore} from '../infra/archive/restore.ts';
import {type PhotoSet,type PhotoSets} from '../packages/contracts/photoSets.ts';
import {boot} from './helpers.ts';

const root='room/photo-sets';
const collection=(name:string,photoIds:string[]):PhotoSet=>({name,id:crypto.randomUUID(),photoIds,coverId:photoIds[0]??null});
test('双方分类同一照片，丢回执幂等，过期不能覆盖，删除分类不改变原件、顺序与注记',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const put=(cookie:string,input:unknown)=>app.call(root,{cookie,method:'PUT',input});
  const list=(cookie:string)=>app.call(root,{cookie});
  const first=crypto.randomUUID(),second=crypto.randomUUID();
  const bytes=await readFile('apps/web/public/favicon.png');
  for(const id of [first,second]){
    assert.equal((await app.call('room/album/'+id,{cookie:a,method:'PUT',raw:bytes,contentType:'image/png'})).status,201);
  }
  const main=await app.store().sharedAlbumPage();
  const note=await app.call('room/album/'+first+'/back',{cookie:b,method:'PUT',input:{text:'合成注记',revision:0}});
  assert.equal(note.status,200);
  const empty={revision:0,items:[]};
  const item=collection('合成旅行',[first,second]);
  const create={action:'create',revision:0,item};
  assert.equal((await list('')).status,401);
  assert.equal((await put('',create)).status,401);
  assert.deepEqual((await list(a)).body,empty);
  for(const bad of [{...item,name:''},{...item,name:'甲'.repeat(33)},{...item,coverId:crypto.randomUUID()},
    {...item,photoIds:[first,first]},{...item,photoIds:[first,...Array.from({length:120},()=>crypto.randomUUID())]},
    {...item,name:'\ud800'},{...item,notes:'伪造'}])assert.equal((await put(a,{...create,item:bad})).status,400);
  assert.equal((await put(a,{...create,member:'b'})).status,400);
  assert.equal((await put(a,{...create,item:collection('未知照片',[crypto.randomUUID()])})).status,409);
  const stale=await fetch(app.origin+'/api/'+root,{method:'PUT',headers:{Cookie:b,Origin:app.origin,
    'X-NF-Member':'a','Content-Type':'application/json'},body:JSON.stringify(create)});
  assert.equal(stale.status,401);
  const peer=app.connect(b);
  await peer.open();
  try{
    const writes=await Promise.all([put(a,create),put(a,create)]);
    for(const response of writes)assert.deepEqual(response.body,{revision:1,items:[item]});
    assert.deepEqual(await peer.next(e=>e.type==='photoSets'),{type:'photoSets'});
    await assert.rejects(peer.next(e=>e.type==='photoSets'||e.type==='album'||e.type==='message',100),/timed out/);
  }finally{await peer.close();}
  const both=await list(b);
  assert.equal(both.headers.get('cache-control'),'no-store');
  assert.deepEqual(both.body,{revision:1,items:[item]});
  assert.equal((await put(b,{...create,revision:1,item:collection(item.name,[first])})).status,409);
  const another=collection('合成生活',[first]);
  assert.equal((await put(b,{...create,revision:1,item:another})).status,200);
  assert.equal((await put(a,{action:'remove',id:item.id,revision:1})).status,409);
  const update={...item,name:'合成山水',coverId:second};
  assert.deepEqual((await put(b,{action:'update',revision:2,item:update})).body,{revision:3,items:[another,update]});
  assert.equal((await put(a,create)).status,409);
  const remove={action:'remove',id:another.id,revision:3};
  assert.deepEqual((await put(a,remove)).body,{revision:4,items:[update]});
  assert.equal((await put(a,remove)).status,200);
  assert.deepEqual(await app.store().sharedAlbumPage(),main);
  assert.deepEqual(await app.store().albumBack(first),note.body);
  assert.equal((await app.store().history(null,null)).messages.length,0);
  assert.equal((await app.call('room/album/'+first,{cookie:b,method:'DELETE'})).status,409);
  assert.deepEqual((await list(b)).body,{revision:4,items:[update]});
  await app.restart();
  assert.deepEqual((await list(a)).body,{revision:4,items:[update]});
  assert.equal((await app.call('session',{cookie:b,method:'DELETE'})).status,200);
  assert.equal((await put(b,{action:'remove',id:item.id,revision:4})).status,401);
});
test('主相册移除清理所有分类，旧回忆仍能读图，快照拒绝失效引用',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const db=app.store(),cookie=await app.login(app.accounts[0]);
  const digest=tokenDigest((await db.pair('a',true)).token);
  const first=crypto.randomUUID(),second=crypto.randomUUID();
  for(const id of [first,second]){
    assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw:await readFile('apps/web/public/favicon.png'),contentType:'image/png'})).status,201);
  }
  const one=collection('海边',[first,second]),two=collection('生活',[first]);
  await db.changePhotoSets(digest,{action:'create',revision:0,item:one});
  await db.changePhotoSets(digest,{action:'create',revision:1,item:two});
  const memory=await db.changeMoment(digest,{kind:'memory',date:'2026-04-02',title:'散步',body:'',albumPhotoIds:[first],shareAI:false});
  assert.ok(Array.isArray(memory));
  assert.equal(await db.removeAlbumPhoto(digest,first),'removed');
  const expected:PhotoSets={revision:3,items:[{...two,coverId:null,photoIds:[]},{...one,coverId:second,photoIds:[second]}]};
  assert.deepEqual(await db.photoSets(digest),expected);
  assert.ok(await db.albumImage(first));
  assert.equal(await db.changePhotoSets(digest,{action:'update',revision:3,item:one}),'conflict');
  const stage=join(app.dir,'set-snapshot'),dest=join(app.dir,'copy');
  await mkdir(stage);
  await db.snapshot(app.mediaRoot,stage);
  assert.equal((await readdir(join(stage,'media'))).length,2);
  const file=join(stage,'room.jsonl'),raw=await readFile(file,'utf8');
  assert.equal(raw.split('photo-sets-v1').length,2);
  await restore(stage,dest);
  const restored=await openStore(join(dest,'db'));
  try{
    assert.equal(await restored.photoSets(digest),'unauthorized');
    const who=tokenDigest((await restored.pair('b',true)).token);
    assert.deepEqual(await restored.photoSets(who),expected);
    assert.deepEqual(await restored.moments(),memory);
  }finally{await restored.close();}
  const corrupt=raw.split('\n').map(line=>line.includes('"table":"room_sequence"')?line.replaceAll(second,first):line).join('\n');
  assert.notEqual(corrupt,raw);
  await writeFile(file,corrupt);
  await assert.rejects(restore(stage,join(app.dir,'bad')));
});
