import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { listMoments, removeMoment, saveMoment } from '../apps/server/moments.ts';
import { schema } from '../apps/server/store.ts';
import { MOMENT_LIMIT, momentCountdown, parseMoment, type MomentInput } from '../packages/contracts/moments.ts';

const memory: MomentInput = {
  date: '2024-03-01', title: '第一次散步', body: '那天的风很轻。', kind: 'memory', shareAI: false,
};

test('时光簿验证日历、长度、版本和显式 AI 授权', () => {
  const { shareAI, ...plain } = memory;
  assert.deepEqual(parseMoment({ ...plain, title: ' 第一次散步 ' }), memory);
  for (const invalid of [
    { date: '2025-02-29' }, { title: ' ' }, { title: '甲'.repeat(61) }, { body: '甲'.repeat(1001) },
    { kind: 'day', shareAI: true }, { shareAI: 'true' }, { shareAI: null },
    { id: randomUUID() }, { revision: 1 }, { id: randomUUID(), revision: -1 },
  ]) {
    assert.equal(parseMoment({ ...plain, ...invalid }), null);
  }
  const id = randomUUID();
  assert.deepEqual(parseMoment({ ...memory, id, revision: 1, shareAI: true }),
    { ...memory, id, revision: 1, shareAI: true });
});

test('倒计时保留未来首次日期、按年重逢并处理闰日', () => {
  assert.deepEqual(momentCountdown('2028-03-01', new Date(2028, 1, 29, 23, 59)),
    { nextDate: '2028-03-01', days: 1 });
  assert.deepEqual(momentCountdown('2024-02-29', new Date(2025, 1, 28)),
    { nextDate: '2025-02-28', days: 0 });
  assert.deepEqual(momentCountdown('2024-12-02', new Date(2025, 11, 3)),
    { nextDate: '2026-12-02', days: 364 });
});

test('时光簿的编辑、删除和 AI 授权遵守版本与容量', async t => {
  const db = new PGlite({ postgresqlconf: 'shared_buffers = 4MB' });
  t.after(() => db.close());
  await db.exec(schema);
  await db.exec(schema);
  assert.equal(await db.transaction(tx => saveMoment(tx, memory)), true);
  const [first] = await listMoments(db);
  assert.deepEqual(first, { ...memory, id: first.id, revision: 1 });
  assert.equal(await saveMoment(db, { ...first, shareAI: true }), true);
  assert.equal(await saveMoment(db, { ...first, title: '过期编辑' }), false);
  assert.equal(await removeMoment(db, first.id, first.revision), false);
  assert.deepEqual((await listMoments(db))[0], { ...first, shareAI: true, revision: 2 });
  assert.equal(await saveMoment(db, { ...first, revision: 2, shareAI: false }), true);

  const day: MomentInput = { ...memory, kind: 'day', title: '见面日', body: '' };
  const writes = await Promise.all(Array.from({ length: MOMENT_LIMIT }, () => saveMoment(db, day)));
  assert.equal(writes.filter(Boolean).length, MOMENT_LIMIT - 1);
  assert.equal((await listMoments(db)).length, MOMENT_LIMIT);
  assert.equal(await removeMoment(db, first.id, 3), true);
  assert.equal(await saveMoment(db, day), true);
  assert.equal(await removeMoment(db, 'bad id', 1), false);
  assert.equal((await listMoments(db)).some(moment => moment.shareAI), false);
});
