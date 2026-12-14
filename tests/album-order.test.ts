import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { AlbumOrder, AlbumPage, AlbumPhoto } from '../packages/contracts/album.ts';
import { boot } from './helpers.ts';

const shared = 'room/album?order=shared';
const cursor = (photo:AlbumPhoto, version?:string) => '&'+new URLSearchParams({
  before_at:photo.createdAt,before_id:photo.id,...(version ? {order_version:version} : {}),
});
async function album(app: Awaited<ReturnType<typeof boot>>) {
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const raw = await readFile('apps/web/public/favicon.png');
  const upload = async (cookie:string) => {
    const response = await app.call('room/album/'+crypto.randomUUID(),{cookie,method:'PUT',raw,contentType:'image/png'});
    assert.equal(response.status,201);
    return (response.body as {photo:AlbumPhoto}).photo;
  };
  const page = async (extra='',cookie=a) => {
    const response = await app.call(shared+extra,{cookie});
    assert.equal(response.status,200);
    assert.equal(response.headers.get('cache-control'),'no-store');
    return response.body as AlbumPage & AlbumOrder;
  };
  const put = (cookie:string,input:unknown) => app.call('room/album/order',{cookie,method:'PUT',input});
  return {a,b,upload,page,put};
}

test('跨页移动插到原目标下标，筛选保留共享次序，不改变时间、旧端、回忆和聊天', async t=>{
  const app = await boot();
  t.after(app.cleanup);
  const {a,b,page,put,upload} = await album(app);
  for(let i=0;i<55;i++) await upload(i===6||i===40?b:a);
  const initial = await page();
  assert.equal(initial.customOrder,false);
  assert.equal(initial.more,true);
  assert.equal(initial.photos.length,50);
  const firstEnd = initial.photos.at(-1)!;
  const firstCursor = cursor(firstEnd,initial.orderVersion);
  const second = await page(firstCursor,b);
  assert.equal(second.more,false);
  const original = [...initial.photos,...second.photos];
  assert.equal(original.length,55);
  const ids = [original[0].id,original[52].id];
  const saved = await app.call('room/moments/with-album',{cookie:a,method:'PUT',input:{
    kind:'memory',date:'2026-01-01',title:'合成回忆',body:'',shareAI:false,albumPhotoIds:ids,
  }});
  assert.equal(saved.status,200);
  const socket = app.connect(b);
  await socket.open();
  try {
    const change = {orderVersion:initial.orderVersion,id:ids[0],targetId:ids[1]};
    const moved = await put(a,change);
    assert.equal(moved.status,200);
    const state = moved.body as AlbumOrder;
    assert.deepEqual(state,{orderVersion:state.orderVersion,customOrder:true});
    assert.notEqual(state.orderVersion,initial.orderVersion);
    assert.deepEqual(await socket.next(e=>e.type==='album'),{type:'album',orderVersion:state.orderVersion});
    assert.equal((await put(a,change)).status,409);
    assert.equal((await app.call(shared+firstCursor,{cookie:b})).status,409);
    const check = async (filter:string,expected:AlbumPhoto[])=>{
      const part = await page(filter,b);
      assert.equal(part.customOrder,true);
      assert.equal(part.orderVersion,state.orderVersion);
      assert.equal(part.more,expected.length>50);
      const rest = part.more ? await page(filter+cursor(part.photos.at(-1)!,part.orderVersion)) : undefined;
      assert.deepEqual([...part.photos,...rest?.photos??[]],expected);
    };
    const expected = original.slice();
    expected.splice(52,0,...expected.splice(0,1));
    await check('',expected);
    await check('&uploader_id=a',expected.filter(p=>p.uploaderId==='a'));
    await check('&uploader_id=b',expected.filter(p=>p.uploaderId==='b'));
    assert.deepEqual((await app.call('room/album',{cookie:b})).body,{photos:initial.photos,more:true});
    assert.deepEqual(await app.store().moments(),saved.body);
    assert.equal((await app.store().history(null,null)).messages.length,0);
    assert.equal((await put(b,{orderVersion:state.orderVersion,id:ids[0],targetId:expected[1].id})).status,200);
    expected.splice(1,0,...expected.splice(52,1));
    assert.deepEqual((await page()).photos,expected.slice(0,50));
    const version = (await page()).orderVersion;
    const recent = await upload(a);
    const updated = await page();
    assert.notEqual(updated.orderVersion,version);
    assert.deepEqual(updated.photos,[recent,...expected.slice(0,49)]);
    assert.equal((await put(a,{orderVersion:version,reset:true})).status,409);
    assert.equal((await app.call('room/album/'+ids[0],{cookie:b,method:'DELETE'})).status,200);
    const after = await page();
    assert.notEqual(after.orderVersion,updated.orderVersion);
    assert.deepEqual(after.photos,[recent,...expected.filter(p=>p.id!==ids[0]).slice(0,49)]);
    assert.equal((await put(a,{orderVersion:after.orderVersion,id:recent.id,targetId:ids[0]})).status,409);
    const reset = await put(b,{orderVersion:after.orderVersion,reset:true});
    assert.equal(reset.status,200);
    assert.equal((reset.body as AlbumOrder).customOrder,false);
    assert.deepEqual((await page()).photos,[recent,...original.slice(1,50)]);
    assert.deepEqual(await app.store().moments(),saved.body);
  } finally {await socket.close();}
});

test('共享顺序严格验参、鉴权与并发，过期回执不覆盖，重启保留', async t=>{
  const app = await boot();
  t.after(app.cleanup);
  const {a,b,page,put,upload} = await album(app);
  const [one,two,three] = [await upload(a),await upload(b),await upload(a)];
  const {orderVersion} = await page();
  const change = {orderVersion,id:one.id,targetId:two.id};
  assert.equal((await put('',change)).status,401);
  assert.equal((await app.call(shared)).status,401);
  for(const bad of [{...change,id:two.id},{...change,reset:true},{...change,uploader_id:'a'},
    {id:one.id,targetId:two.id},{orderVersion,reset:false},{orderVersion,reset:'true'},{...change,orderVersion:7}])
    assert.equal((await put(a,bad)).status,400);
  for(const bad of ['&order=shared',cursor(one),'&order_version=', '&order_version='+orderVersion+'&order_version='+orderVersion])
    assert.equal((await app.call(shared+bad,{cookie:a})).status,400);
  assert.equal((await app.call(shared+cursor(one,orderVersion)+'&uploader_id=b',{cookie:a})).status,409);
  assert.equal((await app.call(shared+cursor({...one,createdAt:'2024-01-01T00:00:00.000Z'},orderVersion),{cookie:a})).status,409);
  assert.deepEqual((await put(a,{orderVersion,reset:true})).body,{orderVersion,customOrder:false});
  const pair = await Promise.all([put(a,change),put(b,{...change,id:three.id})]);
  assert.deepEqual(pair.map(x=>x.status).sort(),[200,409]);
  const now = await page();
  assert.equal(now.orderVersion,(pair.find(r=>r.status===200)!.body as AlbumOrder).orderVersion);
  assert.equal(now.customOrder,true);
  await app.restart();
  assert.deepEqual(await page('',b),now);
  assert.equal((await put(a,change)).status,409);
  assert.equal((await app.call('session',{cookie:b,method:'DELETE'})).status,200);
  assert.equal((await put(b,{orderVersion:now.orderVersion,reset:true})).status,401);
  assert.deepEqual(await page(),now);
});

test('旧库升级和旧程序移除，快照恢复保留顺序、版本与后续冲突保护', async t=>{
  const app = await boot();
  t.after(app.cleanup);
  const {a,b,page,put,upload} = await album(app);
  const [one,two,three] = [await upload(a),await upload(b),await upload(a)];
  const initial = await page();
  const legacy = async (sql:string,args:string[]=[])=>app.restart({beforeOpen:async()=>{
    const db = new PGlite(app.dbPath);
    try {if(args.length)await db.query(sql,args);else await db.exec(sql);}
    finally {await db.close();}
  }});
  await legacy(`DROP TRIGGER album_membership ON album_photos;
    ALTER TABLE album_photos DROP COLUMN shared_position;
    ALTER TABLE room_sequence DROP COLUMN album_order_version;`);
  const upgraded = await page();
  assert.deepEqual(upgraded.photos,initial.photos);
  assert.equal(upgraded.customOrder,false);
  assert.equal((await put(b,{orderVersion:upgraded.orderVersion,id:one.id,targetId:three.id})).status,200);
  const ordered = await page();
  await legacy('UPDATE album_photos SET removed_at=clock_timestamp() WHERE id=$1',[two.id]);
  const after = await page();
  assert.deepEqual(after.photos,ordered.photos.filter(p=>p.id!==two.id));
  assert.notEqual(after.orderVersion,ordered.orderVersion);
  assert.equal((await app.call('room/duty/pause',{cookie:b,method:'PUT',input:{paused:true,pauseRevision:0}})).status,200);
  const stage = join(app.dir,'stage'), jsonl=join(stage,'room.jsonl');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const data = await readFile(jsonl,'utf8');
  const marker='{"requires":"album-order-v1"}\n';
  assert.ok(data.includes(marker));
  assert.ok(data.includes('{"requires":"lamp-pause-v1"}'));
  const check = async (target:string,custom:boolean)=>{
    const dest = join(app.dir,target);
    await restore(stage,dest);
    const db = await openStore(join(dest,'db'));
    try {
      const current=await db.sharedAlbumPage();
      assert.equal((await db.duty('a')).paused,true);
      if(current==='conflict')assert.fail();
      if(custom) assert.deepEqual(current,after);
      else {
        assert.equal(current.customOrder,false);
        assert.deepEqual(current.photos,initial.photos.filter(p=>p.id!==two.id));
      }
      const digest=tokenDigest((await db.pair('a',true)).token);
      assert.equal(await db.removeAlbumPhoto(digest,one.id),'removed');
      assert.equal(await db.sharedAlbumPage(undefined,undefined,current.orderVersion),'conflict');
    } finally {await db.close();}
  };
  await check('restored',true);
  await writeFile(jsonl,marker+data);
  await assert.rejects(restore(stage,join(app.dir,'invalid')));
  await writeFile(jsonl,data.replace(/"shared_position":\d+/g,'"shared_position":1'));
  await assert.rejects(restore(stage,join(app.dir,'duplicate')));
  const unmarked = data.replace(marker,'');
  await writeFile(jsonl,unmarked);
  await check('rollback',true);
  const old = unmarked.trimEnd().split('\n').map(line=>{
    const item = JSON.parse(line);
    if(item.table==='room_sequence')delete item.rows[0].album_order_version;
    if(item.table==='album_photos')for(const row of item.rows)delete row.shared_position;
    return JSON.stringify(item);
  }).join('\n')+'\n';
  await writeFile(jsonl,old);
  await check('legacy',false);
  await writeFile(jsonl,marker+old);
  await assert.rejects(restore(stage,join(app.dir,'missing')));
});
