import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { LampInput } from '../apps/server/lamp.ts';
import { removeMoment, saveMoment } from '../apps/server/moments.ts';
import { perspectivesSchema } from '../apps/server/persistence/perspectives.ts';
import { dataModules } from '../apps/server/persistence/schema.ts';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { Moment } from '../packages/contracts/moments.ts';
import type { PerspectiveAction, Perspectives } from '../packages/contracts/perspectives.ts';
import { boot } from './helpers.ts';

const memory = { date: '2025-05-10', kind: 'memory', title: '合成公园回忆', body: '合成公开说明', shareAI: true } as const;
const secretA = '合成仅甲封存正文';
const secretB = '合成仅乙封存正文';
const sealed = (text: string, revision = 0): PerspectiveAction => ({ action: 'seal', revision, text });
const path = (id: string) => `room/moments/${id}/perspectives`;

test('按已验证身份投影封存正文，公共读取、事件和小灯都只有原有数据', async t => {
  const used = Promise.withResolvers<LampInput>();
  const observed: LampInput[] = [];
  const app = await boot({ generate: async input => { observed.push(input); used.resolve(input); return '合成小灯留言'; } });
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]);
  const b = await app.login(app.accounts[1]);
  const written = await app.call('room/moments', { cookie: a, method: 'PUT', input: memory });
  assert.equal(written.status, 200);
  const [moment] = written.body as Moment[];
  const url = path(moment.id);
  assert.equal((await app.call(url)).status, 401);
  const wrongTab = await fetch(`${app.origin}/api/${url}`, { headers: { Cookie: b, 'X-NF-Member': 'a' } });
  assert.equal(wrongTab.status, 401);
  await wrongTab.body?.cancel();
  assert.equal((await app.call(url, { cookie: b, method: 'PUT', input: sealed(secretB), origin: 'https://invalid.example' })).status, 403);
  assert.equal((await app.call(path(crypto.randomUUID()), { cookie: b })).status, 404);
  assert.equal((await app.call(url + '?member=a', { cookie: b })).status, 400);
  assert.equal((await app.call(url, { cookie: b, method: 'PUT', input: { ...sealed(secretB), memberId: 'a' } })).status, 400);

  const socket = app.connect(b);
  await socket.open();
  try {
    const saved = await app.call(url, { cookie: a, method: 'PUT', input: sealed(secretA) });
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get('cache-control'), 'no-store');
    assert.deepEqual(saved.body, { revision: 1, revealed: false, mine: { status: 'sealed', text: secretA }, theirs: { status: 'empty' } });
    assert.deepEqual(await socket.next(event => event.type === 'perspectives'), { type: 'perspectives' });
    assert.deepEqual((await app.call(url, { cookie: b })).body, { revision: 0, revealed: false, mine: { status: 'empty' }, theirs: { status: 'sealed' } });
    assert.equal((await app.call(url, { cookie: b, method: 'PUT', input: { action: 'withdraw', revision: 0 } })).status, 409);
    for (const publicPath of ['room/moments', 'room/messages', 'room/album', `room/moments/${moment.id}/day?revision=1`]) {
      const response = await app.call(publicPath, { cookie: b });
      assert.equal(response.status, 200, publicPath);
      assert.equal(JSON.stringify(response.body).includes(secretA), false, publicPath);
    }
    assert.deepEqual((await app.call('room/moments', { cookie: a })).body, [moment]);
    assert.equal((await app.call('me/duty', { cookie: a, method: 'PUT', input: { mode: 'always' } })).status, 200);
    await app.call('room/messages', { cookie: b, method: 'POST', input: { clientMessageId: crypto.randomUUID(), body: '还记得合成公园吗' } });
    const reply = await socket.next(event => event.type === 'message' && event.message.origin === 'ai');
    assert.equal(reply.type, 'message');
    const input = await used.promise;
    assert.match(JSON.stringify(input.memories), /合成公开说明/);
    assert.equal(JSON.stringify(input).includes(secretA), false);
    assert.equal((await app.call(url, { cookie: b, method: 'PUT', input: sealed(secretB) })).status, 200);
    await app.call('room/messages', { cookie: b, method: 'POST', input: { clientMessageId: crypto.randomUUID(), body: '再聊合成公园' } });
    await socket.next(event => event.type === 'message' && event.message.origin === 'ai');
    assert.equal(observed.length, 2);
    assert.equal(JSON.stringify(observed).includes(secretA), false);
    assert.equal(JSON.stringify(observed).includes(secretB), false);
  } finally { await socket.close(); }
});

test('两个成员可同时封存，收回和揭晓只按事务顺序，揭晓后各自清除', async t => {
  const db = await openStore();
  t.after(() => db.close());
  await db.seedDemo();
  const a = tokenDigest((await db.pair('a', true)).token);
  const a2 = tokenDigest((await db.pair('a', true)).token);
  const b = tokenDigest((await db.pair('b', true)).token);
  const first = await db.changeMoment(a, memory);
  assert.ok(Array.isArray(first));
  const firstId = first[0].id;
  const concurrent = await Promise.all([db.changePerspective(a, firstId, sealed(secretA)), db.changePerspective(b, firstId, sealed(secretB))]);
  assert.equal(concurrent.filter(result => typeof result !== 'string' && result.revealed).length, 1);
  assert.deepEqual(await db.perspectives(b, firstId), {
    revision: 1, revealed: true, mine: { status: 'sealed', text: secretB }, theirs: { status: 'sealed', text: secretA },
  });
  assert.equal(await db.changePerspective(a, firstId, { action: 'withdraw', revision: 1 }), 'conflict');
  assert.equal(await db.changeMoment(a, { id: firstId, revision: 1, remove: true }), 'perspectives_protected');
  assert.equal(await db.changeMoment(b, { ...first[0], kind: 'day', shareAI: false }), 'perspectives_protected');
  await db.changePerspective(a, firstId, { action: 'clear', revision: 1 });
  assert.deepEqual(await db.perspectives(b, firstId), {
    revision: 1, revealed: true, mine: { status: 'sealed', text: secretB }, theirs: { status: 'cleared' },
  });
  assert.equal(await db.changePerspective(a, firstId, sealed(secretA, 2)), 'conflict');
  assert.equal(await db.changeMoment(a, { id: firstId, revision: 1, remove: true }), 'perspectives_protected');
  await db.changePerspective(b, firstId, { action: 'clear', revision: 1 });
  assert.equal(await db.changePerspective(b, firstId, sealed(secretB, 2)), 'conflict');
  assert.deepEqual(await db.changeMoment(a, { id: firstId, revision: 1, remove: true }), []);

  const second = await db.changeMoment(a, memory);
  assert.ok(Array.isArray(second));
  const secondId = second[0].id;
  const sameMember = await Promise.all([db.changePerspective(a, secondId, sealed(secretA)), db.changePerspective(a2, secondId, sealed('合成另一设备'))]);
  assert.equal(sameMember.filter(result => result === 'conflict').length, 1);
  const [withdraw, seal] = await Promise.all([
    db.changePerspective(a, secondId, { action: 'withdraw', revision: 1 }), db.changePerspective(b, secondId, sealed(secretB)),
  ]);
  assert.ok(typeof seal !== 'string');
  const final = await db.perspectives(b, secondId);
  assert.ok(typeof final !== 'string');
  assert.equal(final.revealed, withdraw === 'conflict');
  assert.equal(final.theirs.status, final.revealed ? 'sealed' : 'empty');
  const third = await db.changeMoment(b, { ...memory, title: '合成删除交错' });
  assert.ok(Array.isArray(third));
  const thirdId = third.find(item => item.id !== secondId)!.id;
  const [draftSeal, removal] = await Promise.all([
    db.changePerspective(a, thirdId, sealed(secretA)), db.changeMoment(b, { id: thirdId, revision: 1, remove: true }),
  ]);
  if (typeof draftSeal === 'string') {
    assert.equal(draftSeal, 'missing');
    assert.ok(Array.isArray(removal));
  } else assert.equal(removal, 'perspectives_protected');
  await db.signOut(a);
  assert.equal(await db.perspectives(a, secondId), 'unauthorized');
  assert.equal(await db.changePerspective(a, secondId, sealed(secretA)), 'unauthorized');
});

test('数据库升级后旧 SQL 无法删除或改类，清空后可删', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(dataModules.filter(module => module.name !== 'perspectives').map(module => module.sql).join('\n'));
  const id = crypto.randomUUID();
  await db.query(`INSERT INTO moments(id,slot,date,title,body,kind) VALUES($1,1,'2025-05-10','合成','旧回忆','memory')`, [id]);
  await db.exec(perspectivesSchema);
  await db.exec(perspectivesSchema);
  await db.query(`INSERT INTO memory_perspectives VALUES($1,'memory',$2,NULL,1,0,false)`, [id, secretA]);
  await assert.rejects(db.transaction(tx => removeMoment(tx, id, 1)), { code: '23001' });
  await assert.rejects(db.transaction(tx => saveMoment(tx, { ...memory, id, revision: 1, kind: 'day', shareAI: false })), { code: '23001' });
  assert.equal((await db.query<{ a_body: string }>('SELECT a_body FROM memory_perspectives')).rows[0].a_body, secretA);
  await db.exec('UPDATE memory_perspectives SET a_body=NULL, protected_kind=NULL, a_revision=2');
  assert.equal(await db.transaction(tx => removeMoment(tx, id, 1)), true);
  assert.equal((await db.query('SELECT 1 FROM memory_perspectives')).rows.length, 0);
});

test('快照保留封存权限和揭晓墓碑，缺失视角表时拒绝恢复', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const store = app.store();
  const a = tokenDigest((await store.pair('a', true)).token);
  const b = tokenDigest((await store.pair('b', true)).token);
  const old = await store.changeMoment(a, memory);
  const current = await store.changeMoment(b, { ...memory, title: '第二条合成回忆' });
  assert.ok(Array.isArray(old) && Array.isArray(current));
  const pendingId = old[0].id;
  const shownId = current.find(item => item.id !== pendingId)!.id;
  await store.changePerspective(a, pendingId, sealed(secretA));
  await store.changePerspective(a, shownId, sealed('合成已清除正文'));
  await store.changePerspective(b, shownId, sealed(secretB));
  await store.changePerspective(a, shownId, { action: 'clear', revision: 1 });
  const stage = join(app.dir, 'snapshot');
  await mkdir(stage);
  await store.snapshot(app.media.root, stage);
  const manifest = await readFile(join(stage, 'room.jsonl'), 'utf8');
  assert.match(manifest, /"requires":"memory-perspectives-v1"/);
  assert.match(manifest, /"memory_perspective_count":2/);
  assert.doesNotMatch(manifest, /合成已清除正文/);
  const backup = join(app.dir, 'restored');
  await restore(stage, backup);
  const restored = await openStore(join(backup, 'db'));
  try {
    const restoredA = tokenDigest((await restored.pair('a', true)).token);
    const restoredB = tokenDigest((await restored.pair('b', true)).token);
    assert.equal(await restored.perspectives(a, pendingId), 'unauthorized');
    assert.deepEqual(await restored.perspectives(restoredB, pendingId), { revision: 0, revealed: false, mine: { status: 'empty' }, theirs: { status: 'sealed' } });
    assert.deepEqual((await restored.perspectives(restoredA, pendingId) as Perspectives).mine, { status: 'sealed', text: secretA });
    assert.deepEqual(await restored.perspectives(restoredA, shownId), { revision: 2, revealed: true, mine: { status: 'cleared' }, theirs: { status: 'sealed', text: secretB } });
  } finally { await restored.close(); }
  type FixtureLine = { table?: string; rows?: Record<string, unknown>[] };
  async function rejectIncomplete(name: string, change: (entries: FixtureLine[]) => void) {
    const entries: FixtureLine[] = manifest.trim().split('\n').map(line => JSON.parse(line));
    change(entries);
    await writeFile(join(stage, 'room.jsonl'), entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await assert.rejects(restore(stage, join(app.dir, name)), /视角不完整/);
  }
  const rowsFor = (entries: FixtureLine[], table: string) => entries.find(entry => entry.table === table)!.rows!;
  await rejectIncomplete('missing-table', entries => {
    const index = entries.findIndex(entry => entry.table === 'memory_perspectives');
    entries.splice(index, 1);
  });
  await rejectIncomplete('missing-row', entries => { rowsFor(entries, 'memory_perspectives').pop(); });
  await rejectIncomplete('missing-count', entries => { delete rowsFor(entries, 'room_sequence')[0].memory_perspective_count; });
  await rejectIncomplete('missing-body', entries => {
    delete rowsFor(entries, 'memory_perspectives').find(row => row.moment_id === shownId)!.a_body;
  });
  await rejectIncomplete('empty-body', entries => {
    rowsFor(entries, 'memory_perspectives').find(row => row.moment_id === pendingId)!.a_body = '';
  });
  await rejectIncomplete('incorrect-clear-revision', entries => {
    rowsFor(entries, 'memory_perspectives').find(row => row.moment_id === shownId)!.a_revision = 1;
  });
  await rejectIncomplete('unwritten-after-reveal', entries => {
    rowsFor(entries, 'memory_perspectives').find(row => row.moment_id === shownId)!.a_revision = 0;
  });
  const legacyManifest = manifest.split('\n').filter(line => !line.includes('"memory_perspectives"') && !line.includes('"memory-perspectives-v1"')).join('\n');
  await writeFile(join(stage, 'room.jsonl'), legacyManifest.replace(/,"memory_perspective_count":2/, ''));
  const legacyDir = join(app.dir, 'legacy-no-perspectives');
  await restore(stage, legacyDir);
  const legacy = await openStore(join(legacyDir, 'db'));
  try {
    const restoredA = tokenDigest((await legacy.pair('a', true)).token);
    assert.deepEqual(await legacy.perspectives(restoredA, pendingId), { revision: 0, revealed: false, mine: { status: 'empty' }, theirs: { status: 'empty' } });
  } finally { await legacy.close(); }
});
