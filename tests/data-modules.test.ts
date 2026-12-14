import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { dataModules } from '../apps/server/persistence/schema.ts';
import { tables } from '../apps/server/snapshot.ts';
import { openStore, schema, tokenDigest } from '../apps/server/store.ts';

test('每张业务表有唯一归属和明确的快照策略，恢复顺序满足外键依赖', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const catalog = async () => (await db.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'")).rows.map(row => row.name);
  let previous = await catalog();
  for (const module of dataModules) {
    await db.exec(module.sql);
    const current = await catalog();
    const created = current.filter(table => !previous.includes(table));
    assert.deepEqual(created.sort(), [...module.snapshot, ...(module.omitFromSnapshot ?? [])].sort(), module.name);
    previous = current;
  }
  await db.exec(schema); // Reopening an existing database must be safe.
  assert.deepEqual((await catalog()).sort(), previous.sort());
  assert.deepEqual(dataModules.flatMap(module => module.snapshot).sort(), [...tables].sort());
  const order: readonly string[] = tables;
  const { rows } = await db.query<{ child: string; parent: string }>(`
    SELECT conrelid::regclass::text AS child, confrelid::regclass::text AS parent
    FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace`);
  for (const { child, parent } of rows) {
    if (child === parent || !order.includes(child)) continue;
    assert.ok(order.includes(parent) && order.indexOf(parent) < order.indexOf(child), parent + ' → ' + child);
  }
});

test('两人共享相册与时光簿，私人收藏隔离，撤回只移除照片关联', async t => {
  const store = await openStore();
  t.after(() => store.close());
  await store.seedDemo();
  const a = tokenDigest((await store.pair('a', true)).token);
  const b = tokenDigest((await store.pair('b', true)).token);
  const photo = await store.createAttachment({
    uploaderId: 'a', kind: 'image', mime: 'image/jpeg', bytes: 3,
    width: 1, height: 1, storageKey: '1'.repeat(48) + '.jpg',
  });
  const album = () => store.history(null, null, 'b', '', 'images');
  const favorites = (id: string) => store.history(null, null, id, '', 'favorites');
  assert.equal(await store.attachment(photo.id, 'b'), null);
  assert.deepEqual((await album()).messages, []);
  const input = { text: null, attachmentId: photo.id };
  assert.deepEqual(await store.write(b, crypto.randomUUID(), input), { error: 'invalid_attachment' });
  const posted = await store.write(a, crypto.randomUUID(), input);
  assert.ok('message' in posted);
  const { seq } = posted.message;
  assert.equal((await store.attachment(photo.id, 'b'))?.messageSeq, seq);
  assert.deepEqual((await album()).messages.map(m => m.attachment?.id), [photo.id]);
  assert.deepEqual(await store.write(a, crypto.randomUUID(), input), { error: 'invalid_attachment' });
  assert.equal(await store.favorite(b, seq, true), 'ok');
  assert.deepEqual((await favorites('a')).messages, []);
  assert.deepEqual((await favorites('b')).messages.map(m => m.seq), [seq]);

  const initial = await store.changeMoment(a, {
    date: '2026-01-01', title: '合成条目', kind: 'memory', body: '照片说明', shareAI: false,
  });
  assert.ok(Array.isArray(initial));
  for(const invalid of [[seq,seq],[seq+1],[0],Array.from({length:10},(_,n)=>n+1)]) {
    assert.equal(await store.changeMoment(b,{...initial[0],sourceSeqs:invalid}),'conflict');
  }
  const linked=await store.changeMoment(a,{...initial[0],sourceSeqs:[seq]});
  assert.ok(Array.isArray(linked));
  assert.deepEqual(linked[0].sources,[{seq,photo:photo.id}]);
  const edited = await store.changeMoment(b, { ...initial[0],revision:linked[0].revision, title: '合成编辑' });
  assert.ok(Array.isArray(edited));
  assert.equal(await store.changeMoment(a, initial[0]), 'conflict');
  assert.equal(await store.recall(b, seq), 'forbidden');
  assert.deepEqual(await store.recall(a, seq), { changed: true, key: photo.storageKey });
  assert.equal(await store.attachment(photo.id, 'a'), null);
  assert.deepEqual((await album()).messages, []);
  assert.deepEqual((await favorites('b')).messages, []);
  assert.equal((await store.history(null, null)).messages[0].recalled, true);
  assert.deepEqual(await store.moments(), [{...edited[0],sourceSeqs:[],sources:[]}]);
  await store.signOut(a);
  assert.equal(await store.changeMoment(a, { ...edited[0], remove: true }), 'unauthorized');
  assert.deepEqual(await store.moments(), [{...edited[0],sourceSeqs:[],sources:[]}]);
});
