import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { boot } from './helpers.ts';

test('时光簿同稿并发、重启重放、改稿冲突和删除后的迟到请求', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const photo = crypto.randomUUID();
  const raw = await readFile('apps/web/public/favicon.png');
  assert.equal((await app.call('room/album/'+photo,{cookie:a,method:'PUT',raw,contentType:'image/png'})).status,201);
  const value = {creationId:crypto.randomUUID(),kind:'memory',title:'合成回忆',date:'2026-01-01',
    body:'合成文本',shareAI:false,albumPhotoIds:[photo]};
  const create = (changes:object={},cookie=a) => app.call('room/moments/create',
    {method:'PUT',cookie,input:{...value,...changes}});
  assert.equal((await create({},'')).status,401);
  for (const changes of [{creationId:undefined},{creationId:'x'},{id:crypto.randomUUID(),revision:1}])
    assert.equal((await create(changes)).status,400);
  assert.equal((await create({albumPhotoIds:[crypto.randomUUID()]})).status,409);
  const pair = await Promise.all([create(),create()]);
  assert.deepEqual(pair.map(response=>response.status),[200,200]);
  assert.deepEqual(pair[0].body,pair[1].body);
  const list = await app.store().moments();
  assert.equal(list.length,1);
  const item=list[0];
  assert.notEqual(item.id,value.creationId);
  assert.equal(item.revision,1);
  assert.deepEqual(item.albumPhotoIds,[photo]);
  for (const change of [{body:'改稿'},{shareAI:true},{albumPhotoIds:[]}])
    assert.equal((await create(change)).status,409);
  await app.restart();
  assert.deepEqual((await create()).body,list);
  const edit = await app.call('room/moments/with-album',{method:'PUT',cookie:b,input:{...item,body:'对方编辑'}});
  assert.equal(edit.status,200);
  assert.equal((await create()).status,409);
  const remove = (revision:number)=>app.call('room/moments',{method:'DELETE',cookie:b,input:{id:item.id,revision}});
  assert.equal((await remove(2)).status,200);
  await app.restart();
  assert.equal((await create()).status,409);
  assert.deepEqual(await app.store().moments(),[]);
  const another = {kind:'day',albumPhotoIds:undefined,creationId:item.id};
  assert.equal((await create(another)).status,200);
  assert.equal((await create(another)).status,200);
  assert.equal((await remove(1)).status,409);
  assert.deepEqual((await app.store().moments()).map(m=>m.kind),['day']);
});
