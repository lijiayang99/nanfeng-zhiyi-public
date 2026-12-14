import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import sharp from 'sharp';
import { listLampMemories } from '../apps/server/moments.ts';
import { openStore } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { Moment } from '../packages/contracts/moments.ts';
import type { Wish, WishChange, WishReceipt } from '../packages/contracts/wishes.ts';
import { boot } from './helpers.ts';

const input = (id = crypto.randomUUID(), title = '合成海边散步') => ({ action: 'save', id, revision: 0, title, note: '合成备注', kind: 'go' }) as const;
const date = '2025-01-02';

test('共享心愿鉴权、并发修订、完成及合成回忆事务，重试不会覆写或重复', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(app.login));
  const get = (cookie: string) => app.call('room/wishes', { cookie });
  const put = (cookie: string, value: unknown) => app.call('room/wishes', { cookie, method: 'PUT', input: value });
  const first = input();
  assert.equal((await get('')).status, 401);
  assert.equal((await put('', first)).status, 401);
  assert.equal((await get(a)).headers.get('cache-control'), 'no-store');
  assert.deepEqual((await get(a)).body, []);
  for (const invalid of [
    { ...first, shareAI: true }, { ...first, memberId: 'b' }, { ...first, note: '文'.repeat(301) },
    { ...first, title: ' ' }, { ...first, note: '\ud800' }, { ...first, revision: -1 },
    { action: 'complete', id: first.id, revision: 1, date: '2025-02-29' },
  ]) assert.equal((await put(a, invalid)).status, 400);
  const stale = await fetch(`${app.origin}/api/room/wishes`, { headers: { Cookie:b, 'X-NF-Member':'a' } });
  assert.equal(stale.status, 401);
  const sockets = [a,b].map(app.connect);
  await Promise.all(sockets.map(socket => socket.open()));
  const both = await Promise.all([put(a, first), put(a, first)]);
  assert.deepEqual(both.map(result => result.status), [200,200]);
  assert.deepEqual(both[0].body, both[1].body);
  for (const socket of sockets) assert.deepEqual(await socket.next(event => event.type === 'wishes'), { type: 'wishes' });
  assert.equal(((await get(b)).body as Wish[]).length, 1);
  const competingEdits = await Promise.all([put(a, {...first, revision:1, note:'合成甲编辑'}), put(b, {...first, revision:1, note:'合成乙编辑'})]);
  assert.deepEqual(competingEdits.map(result => result.status).sort(), [200,409]);
  const complete = { action:'complete', id:first.id, revision:2, date } as const;
  assert.equal((await put(b, complete)).status, 200);
  assert.equal((await put(b, complete)).status, 200);
  assert.deepEqual(await app.store().moments(), []);
  const photo = crypto.randomUUID();
  const raw = await sharp({create:{width:8,height:8,channels:3,background:'#b97963'}}).png().toBuffer();
  assert.equal((await app.call('room/album/'+photo, { cookie:b, method:'PUT', contentType:'image/png', raw })).status, 201);
  const record = { action:'record', id:first.id, revision:3, recordingId:crypto.randomUUID(), date,
    title:'合成当天回忆', body:'合成感受', albumPhotoIds:[photo] } as const satisfies WishChange;
  assert.equal((await put(a, {...record, shareAI:true})).status, 400);
  assert.equal((await put(a, {...record, albumPhotoIds:[crypto.randomUUID()]})).status, 409);
  assert.equal(((await get(a)).body as Wish[])[0].revision, 3);
  assert.deepEqual(await app.store().moments(), []);
  const other = {...record,recordingId:crypto.randomUUID(),body:'合成另一份感受'};
  const converted = await Promise.all([put(a,record), put(b,other)]);
  assert.deepEqual(converted.map(result=>result.status).sort(), [200,409]);
  const winner = converted[0].status === 200 ? record : other;
  const result = converted.find(result=>result.status===200)!.body as WishReceipt;
  assert.ok(result.wish?.memoryId);
  for (const socket of sockets) assert.deepEqual(await socket.next(event=>event.type==='moments'), {type:'moments'});
  const [memory] = await app.store().moments();
  assert.deepEqual(memory, { id:result.wish.memoryId, revision:1, kind:'memory', shareAI:false, date, title:winner.title, body:winner.body, albumPhotoIds:[photo] });
  assert.equal((await app.store().history(null,null)).messages.length, 0);
  assert.equal((await put(a,{...winner,body:'不能伪称改稿已保存'})).status, 409);
  await Promise.all(sockets.map(socket => socket.close()));
  await app.restart();
  assert.deepEqual((await put(a, winner)).body, result);
  assert.equal((await put(b, { action:'reopen', id:first.id, revision:4 })).status, 409);
  assert.equal((await app.call('room/moments', { cookie:b, method:'DELETE', input:{id:memory.id,revision:1} })).status, 200);
  assert.equal((await put(a,{...record,revision:4})).status,409);
  const removed = { action:'remove', id:first.id, revision:4 } as const;
  assert.deepEqual((await put(a,removed)).body,{wish:null});
  assert.deepEqual((await put(b,removed)).body,{wish:null});
  assert.equal((await put(a,first)).status,409);
  assert.deepEqual((await get(b)).body,[]);
});

test('全量快照保留心愿、已移除记录和回忆配图，并拒绝遗漏新表的旧导出', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const put = (change:WishChange) => app.call('room/wishes',{cookie:a,method:'PUT',input:change});
  const record = input(), removed = input(crypto.randomUUID(), '合成将移除的心愿');
  await put(record);
  await put(removed);
  await put({action:'remove',id:removed.id,revision:1});
  await put({action:'complete',id:record.id,revision:1,date});
  const photo = crypto.randomUUID();
  const raw = await sharp({create:{width:8,height:8,channels:3,background:'#885533'}}).png().toBuffer();
  assert.equal((await app.call(`room/album/${photo}`,{cookie:b,method:'PUT',raw,contentType:'image/png'})).status, 201);
  assert.equal((await put({action:'record',id:record.id,revision:2,recordingId:crypto.randomUUID(),date,title:record.title,body:'合成感受',albumPhotoIds:[photo]})).status,200);
  const stage = join(app.dir,'export');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const path = join(stage,'room.jsonl');
  const manifest = await readFile(path,'utf8');
  assert.match(manifest,/"requires":"shared-wishes-v1"/);
  assert.match(manifest,/"shared_wish_count":2/);
  assert.doesNotMatch(manifest,/合成将移除的心愿/);
  const destination = join(app.dir,'restored');
  await restore(stage,destination);
  const restored = await openStore(join(destination,'db'));
  try {
    assert.deepEqual(await restored.wishes(), await app.store().wishes());
    assert.deepEqual(await restored.moments(), await app.store().moments());
    assert.deepEqual((await restored.moments() as Moment[])[0].albumPhotoIds,[photo]);
  } finally { await restored.close(); }
  const db = new PGlite(join(destination,'db'));
  try { assert.deepEqual(await listLampMemories(db),[]); } finally { await db.close(); }
  const lines: Array<{ table?: string; requires?:string; rows?: Record<string,unknown>[] }> = manifest.trim().split('\n').map(line=>JSON.parse(line));
  const withFixture = async (name:string, edit:(entries: typeof lines)=>void) => {
    const entries = structuredClone(lines);
    edit(entries);
    await writeFile(path,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
    await assert.rejects(restore(stage,join(app.dir,name)),/共同心愿不完整/);
  };
  await withFixture('old-export', entries => {
    entries.splice(entries.findIndex(entry=>entry.table==='shared_wishes'),1);
    entries.splice(entries.findIndex(entry=>entry.requires==='shared-wishes-v1'),1);
  });
  await withFixture('missing-count', entries => { delete entries.find(entry=>entry.table==='room_sequence')!.rows![0].shared_wish_count; });
  await withFixture('missing-field', entries => { delete entries.find(entry=>entry.table==='shared_wishes')!.rows![0].note; });
});
