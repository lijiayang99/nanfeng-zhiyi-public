import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import {
  ARCHIVE_DAY_PAGE_LIMIT, ARCHIVE_IMAGE_MAX_BYTES, ARCHIVE_IMPORT_MAX_ENTRIES, ARCHIVE_PAGE_MAX_ENTRIES,
  ARCHIVE_PAGE_MAX_IMAGE_BYTES, type ArchiveEntry, type ArchivePage,
} from '../packages/contracts/archive.ts';
import type { MessagePage } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

const hex = (value: number) => value.toString(16).padStart(64, '0');
const minute = Date.parse('2024-02-14T19:08:00+08:00');
function textEntry(index: number, overrides: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return { id: hex(index), speakerId: 'a', at: minute, ordinal: index, text: '合成历史 ' + index, image: null,
    showTime: false, ...overrides };
}
async function png(size: number): Promise<Buffer> {
  return sharp({
    create: { width: size, height: size, channels: 3, background: '#345568' },
  }).png({ compressionLevel: 0 }).toBuffer();
}
const empty: ArchivePage = { entries: [], more: false };

test('导入事务幂等，同 ID 冲突全部回滚，隐藏保留批次记录', async t => {
  const store = await openStore();
  t.after(() => store.close());
  const batch = hex(1);
  const system = textEntry(2, { speakerId: 'system', text: '你撤回了一条消息', showTime: true });
  const first = textEntry(1);
  assert.deepEqual(await store.archivePage(), empty);
  assert.deepEqual(await store.archiveBatchStatus(batch), { total: 0, visible: 0 });
  assert.deepEqual(await store.importArchive(batch, [first, first]), { inserted: 1, existing: 1 });
  assert.deepEqual(await store.importArchive(batch, [first, system]), { inserted: 1, existing: 1 });
  assert.deepEqual(await store.importArchive(batch, [system, first]), { inserted: 0, existing: 2 });
  assert.deepEqual(await store.importArchive(hex(2), [system]), { inserted: 0, existing: 1 });
  assert.deepEqual(await store.archiveBatchStatus(hex(2)), { total: 0, visible: 0 });
  assert.deepEqual(await store.archivePage(), { entries: [system, first], more: false });

  await assert.rejects(store.importArchive(batch, [first, { ...first, ordinal: 3 }]), { message: 'archive_conflict' });
  await assert.rejects(store.importArchive(batch, [textEntry(3), { ...system, showTime: false }]), { message: 'archive_conflict' });
  assert.deepEqual(await store.archiveBatchStatus(batch), { total: 2, visible: 2 });
  assert.equal(await store.hideArchiveBatch(hex(99)), 'not_found');
  assert.equal(await store.hideArchiveBatch(batch), 'hidden');
  assert.equal(await store.hideArchiveBatch(batch), 'already_hidden');
  assert.deepEqual(await store.archiveBatchStatus(batch), { total: 2, visible: 0 });
  assert.deepEqual(await store.archivePage(), empty);
  await assert.rejects(store.importArchive(batch, [first]), { message: 'archive_batch_hidden' });
  assert.deepEqual(await store.importArchive(hex(2), [first]), { inserted: 0, existing: 1 });
  assert.deepEqual(await store.archivePage(), empty);
  const outcomes = await Promise.all([
    store.importArchive(hex(3), [textEntry(4)]),
    store.importArchive(hex(3), [textEntry(4)]),
  ]);
  assert.deepEqual(outcomes.map(result => result.inserted).sort(), [0, 1]);
  assert.deepEqual(await store.archiveBatchStatus(hex(3)), { total: 1, visible: 1 });
});

test('导入验证时间、原序、正文及 PNG，限制整块资源消耗', async t => {
  const store = await openStore();
  t.after(() => store.close());
  const batch = hex(1);
  const first = textEntry(1);
  await assert.rejects(store.importArchive('f', [first]), { message: 'invalid_archive_batch' });
  await assert.rejects(store.importArchive(batch, []), { message: 'archive_batch_limit' });
  await assert.rejects(store.importArchive(batch, Array(ARCHIVE_IMPORT_MAX_ENTRIES + 1).fill(first)),
    { message: 'archive_batch_limit' });
  const valid = (await png(384)).toString('base64');
  const oversize = (await png(512)).toString('base64');
  const image = textEntry(7, { text: null, image: valid });
  for (const overrides of [
    { id: 'A'.repeat(64) }, { at: minute + 1 }, { ordinal: 0 }, { ordinal: 1.5 },
    { text: '含\0控制字节' }, { image: valid }, { text: null }, { text: '  ' },
    { text: null, image: '!!' }, { text: null, image: 'data:image/png;base64,' + valid },
    { text: null, image: valid.slice(0, 16) },
    { text: null, image: Buffer.from(valid, 'base64').subarray(0, 150).toString('base64') },
    { text: null, image: oversize },
  ]) {
    await assert.rejects(store.importArchive(batch, [first, textEntry(2, overrides)]), { message: 'invalid_archive_entry' });
  }
  assert.ok(Buffer.from(valid, 'base64').byteLength <= ARCHIVE_IMAGE_MAX_BYTES);
  assert.ok(Buffer.from(oversize, 'base64').byteLength > ARCHIVE_IMAGE_MAX_BYTES);
  await assert.rejects(store.importArchive(batch, Array.from({ length: 8 }, (_, i) =>
    ({ ...image, id: hex(10 + i) }))), { message: 'archive_batch_limit' });
  assert.deepEqual(await store.archiveBatchStatus(batch), { total: 0, visible: 0 });
});

test('已登录双方可分页读历史，导入、读取及隐藏与实时消息隔离', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(app.login));
  const socket = app.connect(b);
  await socket.open();
  const store = app.store();
  const notify = t.mock.method(store.push, 'notify', async () => {});
  const publishReply = t.mock.method(store, 'publishReply', async () => null);
  assert.equal((await app.call('room/archive')).status, 401);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    assert.equal((await app.call('room/archive', { cookie: a, method, input: {} })).status, 404);
  }
  for (const query of [
    'before_at=' + minute,
    'before_id=' + hex(1) + '&before_ordinal=0&before_at=' + minute,
    'before_id=' + hex(1) + '&before_ordinal=1&before_at=' + (minute + 1),
    'before_id=' + hex(1) + '&before_ordinal=1&before_at=' + minute + '&before_at=' + minute,
  ]) {
    const response = await app.call('room/archive?' + query, { cookie: a });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'invalid_cursor' });
  }
  async function send(body: string) {
    return app.call('room/messages', { cookie: a, method: 'POST',
      input: { body, clientMessageId: crypto.randomUUID(), replyPolicy: 'human-only' } });
  }
  assert.equal((await send('导入前实时消息')).status, 201);
  await socket.next(event => event.type === 'message');
  assert.equal(notify.mock.callCount(), 1);
  const textItems = Array.from({ length: ARCHIVE_PAGE_MAX_ENTRIES + 4 }, (_, i) =>
    textEntry(i + 1, { ordinal: 1 + Math.floor(i / 2), at: i < 2 ? minute - 60_000 : minute }));
  const image = (await png(384)).toString('base64');
  const imageSize = Buffer.from(image, 'base64').length;
  assert.ok(imageSize * 2 <= ARCHIVE_PAGE_MAX_IMAGE_BYTES && imageSize * 3 > ARCHIVE_PAGE_MAX_IMAGE_BYTES);
  const imageItems = [100, 101, 102].map(i => textEntry(i, { text: null, image, at: minute + 60_000 }));
  assert.deepEqual(await store.importArchive(hex(1), [...textItems, ...imageItems]),
    { inserted: textItems.length + imageItems.length, existing: 0 });
  const first = await app.call('room/archive', { cookie: a });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.deepEqual(first.body, { entries: imageItems.slice(1).reverse(), more: true });
  assert.deepEqual((await app.call('room/archive', { cookie: b })).body, first.body);

  async function pageAfter({ at, ordinal, id }: ArchiveEntry) {
    const response = await app.call('room/archive?' + new URLSearchParams({
      before_at: String(at), before_ordinal: String(ordinal), before_id: id,
    }), { cookie: b });
    assert.equal(response.status, 200);
    return response.body as ArchivePage;
  }
  const second = await pageAfter(imageItems[1]);
  assert.equal(second.entries.length, ARCHIVE_PAGE_MAX_ENTRIES);
  assert.equal(second.more, true);
  const final = await pageAfter(second.entries.at(-1)!);
  assert.equal(final.more, false);
  assert.deepEqual([...second.entries, ...final.entries], [imageItems[0], ...textItems.toReversed()]);

  const history = async () => (await app.call('room/messages', { cookie: b })).body as MessagePage;
  const before = (await history()).messages;
  assert.deepEqual(before.map(m => [m.seq, m.body, m.readByPeer]), [[1, '导入前实时消息', false]]);
  assert.deepEqual(await store.readStatus([1, 2, 3]), []);
  assert.equal(await store.hideArchiveBatch(hex(1)), 'hidden');
  assert.deepEqual((await app.call('room/archive', { cookie: b })).body, empty);
  assert.deepEqual((await history()).messages, before);
  await assert.rejects(socket.next(event => ['message', 'read', 'recall', 'favorite'].includes(event.type), 125),
    /timed out/);
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(publishReply.mock.callCount(), 0);
  assert.equal((await send('导入后实时消息')).status, 201);
  await socket.next(event => event.type === 'message');
  assert.deepEqual((await history()).messages.map(message => message.seq), [1, 2]);
  await socket.close();
});

test('历史按北京日期、分钟、发送方和内容筛选，日期索引只列可见历史', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(app.login));
  assert.equal((await app.call('room/archive/days')).status, 401);
  assert.equal((await app.call('room/archive/days', { cookie: a, method: 'POST', input: {} })).status, 404);
  const localTime = (value: string) => Date.parse(value + ':00+08:00');
  const pastYear = textEntry(1, { at: localTime('2023-12-31T23:59') });
  const leapDay = textEntry(2, { at: localTime('2024-02-29T23:59'), text: 'HELLO% 前一天' });
  const midnight = localTime('2024-03-01T00:00');
  const lastOfTie = textEntry(3, { at: midnight, text: 'HELLO% 合成一' });
  const firstOfTie = textEntry(4, { at: midnight, ordinal: lastOfTie.ordinal, speakerId: 'b', text: 'hello% 合成二' });
  const notWildcard = textEntry(5, { at: midnight, text: 'HELLOx 合成三' });
  const photo = textEntry(6, {
    at: midnight + 60_000, speakerId: 'b', text: null, image: (await png(24)).toString('base64'),
  });
  const system = textEntry(7, { at: midnight + 120_000, speakerId: 'system', text: '合成撤回提示' });
  const store = app.store();
  const visible = [pastYear, leapDay, lastOfTie, firstOfTie, notWildcard, photo, system];
  await store.importArchive(hex(1), visible);
  await store.importArchive(hex(2), [
    textEntry(8, { at: midnight, text: 'HELLO% 已隐藏' }), textEntry(9, { at: localTime('2024-04-01T00:00') }),
  ]);
  await store.hideArchiveBatch(hex(2));
  async function search(params: Record<string, string>, cookie = a) {
    const response = await app.call('room/archive?' + new URLSearchParams(params), { cookie });
    assert.equal(response.status, 200);
    return response.body;
  }
  assert.deepEqual(await search({}), { entries: [system, photo, notWildcard, firstOfTie, lastOfTie, leapDay, pastYear], more: false });
  assert.deepEqual(await search({ date: '2024-02' }), { entries: [leapDay], more: false });
  assert.deepEqual(await search({ date: '2023' }), { entries: [pastYear], more: false });
  const query = { date: '2024-03-01', q: '  hElLo%  ', from_time: '00:00', to_time: '00:00', body_type: 'text' };
  assert.deepEqual(await search(query, b), { entries: [firstOfTie, lastOfTie], more: false });
  assert.deepEqual(await search({ ...query, before_at: String(firstOfTie.at),
    before_ordinal: String(firstOfTie.ordinal), before_id: firstOfTie.id }), { entries: [lastOfTie], more: false });
  assert.deepEqual(await search({ ...query, speaker_id: 'b' }), { entries: [firstOfTie], more: false });
  assert.deepEqual(await search({ date: '2024-03-01', body_type: 'image', speaker_id: 'b', from_time: '00:01', to_time: '00:01' }),
    { entries: [photo], more: false });
  assert.deepEqual(await search({ date: '2024-03-01', filter: 'images' }), { entries: [photo], more: false });
  assert.deepEqual(await search({ date: '2024-03-01', body_type: 'image', q: 'hello' }), empty);
  assert.deepEqual(await search({ date: '2024-03-01', speaker_id: 'system' }), { entries: [system], more: false });
  for (const type of ['audio', 'call']) assert.deepEqual(await search({ body_type: type }), empty);
  assert.deepEqual(await search({ filter: 'favorites' }), empty);
  for (const query of ['date=2024-02-30', 'body_type=html', 'from_time=24:00', 'from_time=00:02&to_time=00:01',
    'q=%00', 'speaker_id=other', 'q=a&q=b']) {
    const response = await app.call('room/archive?' + query, { cookie: a });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'invalid_search' });
  }
  assert.equal((await app.call('room/messages?speaker_id=system', { cookie: a })).status, 400);

  const days = [{ date: '2024-03-01', count: 5 }, { date: '2024-02-29', count: 1 }, { date: '2023-12-31', count: 1 }];
  for (const cookie of [a, b]) {
    const response = await app.call('room/archive/days', { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(response.body, { days });
  }
  assert.deepEqual((await app.call('room/archive/days?before_date=2024-03-01', { cookie: a })).body, { days: days.slice(1) });
  for (const query of ['before_date=2024-02-30', 'before_date=2024-03',
    'before_date=2024-03-01&before_date=2024-02-29']) {
    const response = await app.call('room/archive/days?' + query, { cookie: a });
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'invalid_cursor' });
  }
});

test('历史日期索引限制结果数，早期日期仍可用末日游标获取', async t => {
  const store = await openStore();
  t.after(() => store.close());
  assert.deepEqual(await store.archiveDays(), { days: [] });
  const start = Date.parse('1969-06-01T23:59:00+08:00');
  const count = ARCHIVE_DAY_PAGE_LIMIT + 7;
  const entries = Array.from({ length: count }, (_, i) => textEntry(i + 1, { at: start + i * 86_400_000 }));
  const days = entries.toReversed().map(({ at }) => ({
    date: new Date(at + 8 * 60 * 60_000).toISOString().slice(0, 10), count: 1,
  }));
  await store.importArchive(hex(1), entries);
  const first = await store.archiveDays();
  assert.deepEqual(first.days, days.slice(0, ARCHIVE_DAY_PAGE_LIMIT));
  assert.deepEqual(await store.archiveDays(first.days.at(-1)?.date), { days: days.slice(ARCHIVE_DAY_PAGE_LIMIT) });
  assert.deepEqual(await store.archivePage(undefined, { date: '1969-06-01', fromTime: '23:59', toTime: '23:59' }),
    { entries: [entries[0]], more: false });
});

test('逻辑快照保留可见和隐藏批次，旧快照可恢复成空历史且序号连续', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nf-archive-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const older = join(root, 'older');
  await mkdir(source);
  await mkdir(older);
  const visible = textEntry(1, { text: null, image: (await png(24)).toString('base64') });
  const hidden = textEntry(2, { speakerId: 'system', text: '你们现在是好友了', showTime: true });
  const store = await openStore();
  try {
    await store.seedDemo();
    await store.importArchive(hex(1), [visible]);
    await store.importArchive(hex(2), [hidden]);
    assert.equal(await store.hideArchiveBatch(hex(2)), 'hidden');
    const digest = tokenDigest((await store.pair('b', true)).token);
    await store.write(digest, crypto.randomUUID(), { text: '合成实时消息', attachmentId: null, replyPolicy: 'human-only' });
    await store.snapshot(join(root, 'original-media'), source);
  } finally { await store.close(); }
  const snapshot = await readFile(join(source, 'room.jsonl'), 'utf8');
  await writeFile(join(older, 'room.jsonl'), snapshot.split('\n')
    .filter(line => !line.startsWith('{"table":"archive_')).join('\n'));
  for (const [path, withArchive] of [[source, true], [older, false]] as const) {
    const destination = path + '-restored';
    await restore(path, destination);
    const restored = await openStore(join(destination, 'db'));
    try {
      assert.deepEqual(await restored.archivePage(), withArchive ? { entries: [visible], more: false } : empty);
      assert.deepEqual(await restored.archiveBatchStatus(hex(2)), { total: withArchive ? 1 : 0, visible: 0 });
      if (withArchive) await assert.rejects(restored.importArchive(hex(2), [hidden]), { message: 'archive_batch_hidden' });
      assert.deepEqual((await restored.history(null, null)).messages.map(message => message.seq), [1]);
      const digest = tokenDigest((await restored.pair('b', true)).token);
      const next = await restored.write(digest, crypto.randomUUID(), {
        text: '恢复后的合成消息', attachmentId: null, replyPolicy: 'human-only',
      });
      assert.ok('message' in next && next.message.seq === 2);
    } finally { await restored.close(); }
  }
});

test('新版历史搜索有独立路径，变更号覆盖等量替换且只允许登录后读取',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  for(const path of ['room/archive/revision','room/archive/search?q=合成']){
    assert.equal((await app.call(path)).status,401);
  }
  const cookie=await app.login(app.accounts[0]);
  const revision=async()=>JSON.stringify((await app.call('room/archive/revision',{cookie})).body);
  const first=await revision();
  await app.store().importArchive(hex(77),[textEntry(27)]);
  const second=await revision();
  assert.notEqual(first,second);
  await app.store().hideArchiveBatch(hex(77));
  await app.store().importArchive(hex(78),[textEntry(28)]);
  assert.notEqual(second,await revision());
  const hits=async(q:string)=>(await app.call('room/archive/search?q='+encodeURIComponent(q),{cookie})).body;
  assert.deepEqual(await hits('27'),empty);
  assert.deepEqual(await hits('28'),{entries:[textEntry(28)],more:false});
});
