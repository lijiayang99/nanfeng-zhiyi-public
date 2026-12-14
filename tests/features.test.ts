import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { loadAssets } from '../apps/server/main.ts';
import { Calls } from '../apps/server/calls.ts';
import { openStore, tokenDigest, type Store } from '../apps/server/store.ts';
import { mergeMessages, type Message, type MessagePage } from '../packages/contracts/chat.ts';
import type { DutyState } from '../packages/contracts/duty.ts';
import type { ServerEvent } from '../packages/contracts/signaling.ts';
import { boot } from './helpers.ts';

test('引用只展开一级，收藏仅本人可见，搜索按字面匹配并支持翻页与重启', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const { call, accounts, login, connect } = server;
  const [a, b] = await Promise.all(accounts.map(login));
  const aSocket = connect(a);
  const bSocket = connect(b);
  await Promise.all([aSocket.open(), bSocket.open()]);
  const send = (input: object) => call('room/messages', { cookie: a, method: 'POST', input });
  const page = async (cookie: string, query = '') =>
    (await call('room/messages' + query, { cookie })).body as MessagePage;
  const save = (seq: number, favorite: boolean) =>
    call('me/favorites/' + seq, { cookie: a, method: 'PUT', input: { favorite } });

  assert.equal((await send({ clientMessageId: randomUUID(), body: '无效', replyToSeq: 1 })).status, 400);
  assert.equal((await send({ clientMessageId: randomUUID(), body: '无效', replyPolicy: 'all' })).status, 400);
  assert.equal((await save(1, true)).status, 404);
  const first = { clientMessageId: randomUUID(), body: '合成 SAMPLE 12%_晴' };
  assert.equal((await send(first)).status, 201);
  assert.equal((await save(1, true)).status, 200);
  assert.deepEqual(await aSocket.next(event => event.type === 'favorite'), { type: 'favorite', seq: 1, favorite: true });
  await assert.rejects(bSocket.next(event => event.type === 'favorite', 60), /timed out/);
  const second = { clientMessageId: randomUUID(), body: '合成样例', replyToSeq: 1, replyPolicy: 'human-only' };
  const reply = (await send(second)).body as Message;
  assert.equal(reply.replyTo?.body, first.body);
  assert.equal(reply.replyPolicy, 'human-only');
  assert.equal((await send(second)).status, 200);
  assert.equal((await send({ ...second, replyToSeq: null })).status, 409);
  assert.equal((await send({ ...second, replyPolicy: 'allow-ai' })).status, 409);
  const third = (await send({ clientMessageId: randomUUID(), body: '合成 3', replyToSeq: 2 })).body as Message;
  assert.equal(third.replyTo?.seq, 2);
  assert.equal(third.replyTo?.replyTo, undefined);
  assert.deepEqual((await page(b, '?filter=favorites')).messages, []);
  const visible = (await page(b)).messages;
  assert.equal(visible[0].favorite, false);
  assert.equal(visible[1].replyTo?.favorite, undefined);
  assert.equal((await page(a, '?q=sample')).messages[0].seq, 1);
  assert.deepEqual((await page(a, '?q=%25_')).messages.map(m => m.seq), [1]);
  assert.deepEqual((await page(a, '?q=合成&before_seq=3')).messages.map(m => m.seq), [1, 2]);
  assert.equal((await call('room/messages?filter=unsupported', { cookie: a })).status, 400);

  const saved = (await page(a, '?filter=favorites')).messages[0];
  assert.equal(saved.favorite, true);
  const map = new Map([[1, saved]]);
  mergeMessages(map, [{ ...saved, favorite: undefined }]);
  assert.equal(map.get(1)?.favorite, true);
  await Promise.all([aSocket.close(), bSocket.close()]);
  await server.restart();
  assert.equal((await page(a, '?filter=favorites&q=合成')).messages[0].seq, 1);
  assert.equal((await page(a)).messages[1].replyTo?.seq, 1);
  assert.equal((await save(1, false)).status, 200);
  assert.deepEqual((await page(a, '?filter=favorites')).messages, []);
});

test('双方独立值班，本人发言不关灯，手动关灯能阻止迟发', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const { call, accounts, login, connect } = server;
  const [a, b] = await Promise.all(accounts.map(login));
  const put = (cookie: string, path: string, input: object) => call(path, { cookie, input, method: 'PUT' });
  const mode = (cookie: string, mode: string) => put(cookie, 'me/duty', { mode });
  const duty = async () => (await call('room/duty', { cookie: a })).body as DutyState;
  const say = async (cookie: string, body: string, replyPolicy = 'allow-ai') => {
    const result = await call('room/messages', { method: 'POST', cookie, input: { clientMessageId: randomUUID(), body, replyPolicy } });
    assert.equal(result.status, 201);
    return result.body as Message;
  };

  assert.equal((await duty()).peer.active, false);
  assert.equal((await mode(b, 'always')).status, 200);
  assert.equal((await put(a, 'me/duty', { mode: 'off', id: 'b' })).status, 400);
  assert.equal((await put(a, 'me/ai-consent', { consented: false })).status, 404);
  await mode(a, 'always');
  await mode(a, 'off');
  assert.equal((await duty()).peer.active, true);
  const note = '这是合成值班留言';
  assert.equal((await put(b, 'me/duty', { mode: 'hour', note: '字'.repeat(201) })).status, 400);
  assert.equal((await put(b, 'me/duty', { mode: 'hour', note })).status, 200);
  assert.ok(!JSON.stringify(await duty()).includes(note));
  await server.restart();
  const otherSocket = connect(a);
  const socket = connect(b);
  await Promise.all([socket.open(), otherSocket.open()]);
  assert.equal((await duty()).peer.active, false);
  await mode(b, 'always');
  assert.equal(((await call('room/duty', { cookie: b })).body as DutyState).note, note);
  await say(a, '取消旧任务');
  await say(b, '真人接话');
  assert.equal((await duty()).peer.active, true);
  await mode(b, 'always');
  await say(a, '撤回旧任务');
  await mode(b, 'off');
  assert.equal((await duty()).peer.active, false);
  await mode(a, 'always');
  await mode(b, 'always');
  await say(a, '留给本人', 'human-only');
  assert.equal((await duty()).me.active, true);
  await say(a, '连续消息第一条');
  const trigger = await say(a, '值班触发');
  const event = await socket.next(e => e.type === 'message' && e.message.origin === 'ai');
  assert.ok(event.type === 'message');
  assert.equal(event.message.speakerId, 'b');
  assert.equal(event.message.body, note);
  assert.equal(event.message.replyTo?.seq, trigger.seq);
  await mode(a, 'always');
  const reverse = await say(b, '反向触发');
  const reverseEvent = await socket.next(e => e.type === 'message' && e.message.origin === 'ai');
  assert.ok(reverseEvent.type === 'message');
  assert.equal(reverseEvent.message.speakerId, 'a');
  assert.equal(reverseEvent.message.replyTo?.seq, reverse.seq);
  const history = (await call('room/messages', { cookie: a })).body as MessagePage;
  assert.deepEqual(history.messages.filter(x => x.origin === 'ai').map(x => x.replyTo?.seq), [trigger.seq, reverse.seq]);
  assert.equal((await put(b, 'me/duty', { mode: 'always', note: '' })).status, 200);
  assert.equal(((await call('room/duty', { cookie: b })).body as DutyState).note, '');
  await put(b, 'me/duty', { mode: 'hour', note });
  await mode(b, 'off');
  assert.equal(((await call('room/duty', { cookie: b })).body as DutyState).note, note);
  assert.equal((await duty()).me.active, true);
  await Promise.all([socket.close(), otherSocket.close()]);
});

test('发布事务检查到期边界、版本和幂等键，重复通话不会消耗序号', async t => {
  let time = Date.now();
  const store = await openStore(undefined, () => time);
  t.after(() => store.close());
  const accounts = await store.seedDemo();
  const [a, b] = await Promise.all(accounts.map(async account => {
    const session = await store.signIn(account.login, account.password);
    return tokenDigest(session!.token);
  }));
  const say = async (digest: string) => {
    const result = await store.write(digest, randomUUID(), { text: '测试', attachmentId: null });
    assert.ok('kind' in result);
    return result;
  };
  await store.changeDuty(b, { mode: 'hour' });
  const job = (await say(a)).job!;
  assert.equal((await store.duty('b')).me.expiresAtMs, time + 3_600_000);
  time += 3_600_000;
  assert.equal((await store.duty('b')).me.active, false);
  assert.equal(await store.publishReply(job), null);
  await store.changeDuty(b, { mode: 'always' });
  assert.equal(await store.publishReply(job), null);
  const canceled = (await say(a)).job!;
  await say(b);
  await store.changeDuty(b, { mode: 'always' });
  assert.equal(await store.publishReply(canceled), null);
  const next = (await say(a)).job!;
  await store.changeDuty(b, { mode: 'off' });
  await store.changeDuty(b, { mode: 'always' });
  assert.equal(await store.publishReply(next), null);
  const valid = (await say(a)).job!;
  const replies = await Promise.all([store.publishReply(valid), store.publishReply(valid)]);
  assert.equal(replies.filter(Boolean).length, 1);
  const input = { callerId: 'a', callId: randomUUID(), media: 'video', outcome: 'declined', durationMs: null } as const;
  const event = await store.appendCallEvent(input);
  assert.equal(await store.appendCallEvent(input), null);
  assert.equal((await say(a)).message.seq, event!.seq + 1);
  const history = await store.history(null, null);
  assert.ok(history.messages.every((message, index) => message.seq === index + 1));
});

test('已挂断时，数据库迟到返回不会补发振铃或接听', async () => {
  const events: ServerEvent[] = [];
  const saved = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const store = {
    createCall: () => saved.promise,
    markCallActive: () => answered.promise,
    endCall: async () => true,
    appendCallEvent: async () => null,
  } as unknown as Store;
  const calls = new Calls(store, {
    sendTo: (_, event) => events.push(event), broadcast: event => events.push(event), peerOnline: () => true,
  }, { ringTimeoutMs: 10000, iceServers: [] });
  const first = randomUUID();
  const ringing = calls.invite('a', first, 'audio');
  await calls.end('a', first);
  saved.resolve();
  await ringing;
  assert.deepEqual(events.map(e => e.type), ['call.finished']);
  const second = randomUUID();
  await calls.invite('a', second, 'video');
  const accepting = calls.accept('b', second);
  await calls.end('a', second);
  answered.resolve();
  await accepting;
  assert.deepEqual(events.map(e => e.type), ['call.finished', 'call.ringing', 'call.invite', 'call.finished']);
});

test('已有 R2 账号和消息增量升级后保留，双方授权默认关闭', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-r2-db-'));
  const path = join(dir, 'db');
  t.after(() => rm(dir, { recursive: true }));
  const old = new PGlite(path);
  try {
    // Minimal pre-upgrade schema, without reply_to_seq or the new per-user tables.
    await old.exec(`
      CREATE TABLE participants (
        id text PRIMARY KEY, name text, login text, salt bytea, password_hash bytea
      );
      INSERT INTO participants VALUES ('a','测试甲','test_a','',''), ('b','测试乙','test_b','','');
      CREATE TABLE room_sequence(room integer PRIMARY KEY, seq integer);
      INSERT INTO room_sequence VALUES (1, 1);
      CREATE TABLE messages (
        seq integer PRIMARY KEY, speaker_id text, client_message_id uuid, origin text,
        body_type text, body text, attachment_id uuid, reply_policy text DEFAULT 'allow-ai', created_at timestamptz DEFAULT clock_timestamp()
      );
      INSERT INTO messages VALUES (1, 'a', gen_random_uuid(), 'human', 'text', '升级前', NULL, 'allow-ai', now());
    `);
  } finally { await old.close(); }
  const store = await openStore(path);
  try {
    assert.deepEqual(await store.seedDemo(), []);
    assert.equal((await store.room('a')).me.name, '测试甲');
    const previous = (await store.history(null, null, 'b')).messages[0];
    assert.equal(previous.body, '升级前');
    assert.equal(previous.replyTo, null);
    assert.equal(previous.favorite, false);
    const duty = await store.duty('a');
    assert.equal(duty.me.active, false);
    assert.equal(duty.peer.active, false);
    const call = await store.appendCallEvent({
      callerId: 'b', callId: randomUUID(), media: 'audio', outcome: 'declined', durationMs: null,
    });
    assert.equal(call?.seq, 2);
  } finally { await store.close(); }
});

test('构建静态资源白名单包括图片与字体，忽略源映射和非文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-assets-'));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(join(dir, 'index.html'), '<main></main>');
  await mkdir(join(dir, 'assets', 'folder.png'), { recursive: true });
  const expected = { webp: 'image/webp', svg: 'image/svg+xml', png: 'image/png', woff2: 'font/woff2' };
  for (const ext of [...Object.keys(expected), 'map']) {
    await writeFile(join(dir, 'assets', 'sample.' + ext), 'sample');
  }
  const assets = await loadAssets(pathToFileURL(dir + '/'));
  for (const [ext, mime] of Object.entries(expected)) {
    assert.equal(assets.get('/assets/sample.' + ext)?.contentType, mime);
  }
  assert.equal(assets.size, 1 + Object.keys(expected).length);
});

test('纪念日按自然日计算，同步给双方，防止旧页面覆盖新设置', async t => {
  const { describeDay, validDate } = await import('../packages/contracts/anniversary.ts');
  assert.equal(validDate('2025-02-29'), false);
  assert.equal(describeDay('2024-02-29', new Date(2024, 2, 1)), '我们在一起的第 2 天');
  assert.equal(describeDay('2024-03-02', new Date(2024, 2, 1, 23, 45)), '距离纪念日还有 1 天');
  const server = await boot();
  t.after(() => server.cleanup());
  const { call, accounts, connect, login } = server;
  const [a, b] = await Promise.all(accounts.map(login));
  const ws = connect(b);
  await ws.open();
  const route = 'room/anniversary';
  const put = (cookie: string, date: string | null, revision: number) => call(route, { cookie, method: 'PUT', input: { date, revision } });
  assert.equal((await call(route)).status, 401);
  assert.equal((await put(a, '2024-02-30', 0)).status, 400);
  assert.equal((await put(a, '2024-02-29', 0)).status, 200);
  const value = { date: '2024-02-29', revision: 1 };
  assert.deepEqual(await ws.next(e => e.type === 'anniversary'), { type: 'anniversary', value });
  assert.equal((await put(b, null, 0)).status, 409);
  await ws.close();
  await server.restart();
  assert.deepEqual((await call(route, { cookie: b })).body, value);
  assert.deepEqual((await put(b, null, 1)).body, { date: null, revision: 2 });
});

test('所有设备持续离线才开灯，消息不提前触发，回来取消待发，在线手动可开', async t => {
  const server = await boot({offlineGraceMs: 350});
  t.after(() => server.cleanup());
  const [a,b] = await Promise.all(server.accounts.map(server.login));
  const open = async (cookie: string) => { const ws = server.connect(cookie); await ws.open(); return ws; };
  const viewer = await open(a);
  const phone = await open(b);
  const tablet = await open(b);
  const duty = async () => (await server.store().duty('a')).peer;
  const wait = (ms=500) => new Promise(resolve => setTimeout(resolve,ms));
  const send = (body:string) => server.call('room/messages',
    {cookie:a,method:'POST',input:{body,clientMessageId:randomUUID()}});
  await phone.close();
  await wait();
  assert.equal((await duty()).active, false);
  await tablet.close();
  await send('还没有到时间');
  assert.equal((await duty()).active, false);
  const back = await open(b);
  await wait();
  assert.equal((await duty()).active, false);
  await back.close();
  await wait(500);
  assert.deepEqual(await duty(), {active:true,expiresAtMs:null});
  await send('小灯正在准备回复');
  const returned = await open(b);
  assert.equal((await duty()).active, false);
  await send('在线只让本人接收');
  await wait(1700);
  assert.deepEqual((await server.store().history(null,null)).messages.map(m=>m.origin),['human','human','human']);
  await server.call('me/duty',{cookie:b,method:'PUT',input:{mode:'always'}});
  const extra = await open(b);
  assert.equal((await duty()).active,true);
  await send('手动开灯后');
  const event = await viewer.next(e => e.type === 'message' && e.message.origin === 'ai');
  assert.ok(event.type === 'message' && event.message.speakerId === 'b' && event.message.replyTo?.seq === 4);
  await Promise.all([viewer.close(),returned.close(),extra.close()]);
});

test('离线起点跨重启保留，上线清空计时，旧任务不能补发', async t => {
  const app = await boot();
  t.after(() => app.cleanup());
  const initial = await app.store().offlineSince('b');
  await app.restart();
  assert.equal(await app.store().offlineSince('b'),initial);
  await app.store().backOnline('b');
  assert.ok(await app.store().offlineSince('b') > initial);
});

test('普通消息不绕过计时器，只有亮灯后才可交给模型', async t => {
  let now = Date.now();
  const seen: string[] = [];
  const store = await openStore(undefined, () => now, async input => { seen.push(input.text); return '合成回复'; });
  t.after(() => store.close());
  await store.seedDemo();
  const a = tokenDigest((await store.pair('a',true)).token);
  const b = tokenDigest((await store.pair('b',true)).token);
  const send = (text: string, replyPolicy: 'allow-ai' | 'human-only') => store.write(a, randomUUID(),
    {text, attachmentId: null, replyPolicy});
  const privateMessage = await send('私密留言', 'human-only');
  assert.ok('kind' in privateMessage && !privateMessage.job);
  const early = await send('普通来信','allow-ai');
  assert.ok('kind' in early && !early.job);
  assert.ok(await store.startOffline('b', () => true));
  const first = await send('第一条', 'allow-ai');
  assert.ok('kind' in first && first.job);
  assert.equal((await store.publishReply(first.job))?.body,'合成回复');
  assert.deepEqual(seen, ['第一条']);
  await store.changeDuty(b, {mode:'hour'});
  assert.ok(await store.startOffline('b', () => true));
  now += 3_600_001;
  assert.deepEqual((await store.duty('b')).me, {active:true, expiresAtMs:null});
  await store.changeDuty(b, {mode:'off'});
  assert.equal(await store.startOffline('b', () => false), false);
  assert.equal((await store.duty('b')).me.active, false);
});

test('个人外观只同步本账号，换设备和重启仍保留', async t => {
  const app = await boot();
  t.after(() => app.cleanup());
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const input = {theme:'night',large:true,faces:{a:2,b:1}};
  assert.equal((await app.call('me/look',{cookie:a,method:'PUT',input:{...input,faces:{a:7,b:0}}})).status,400);
  assert.equal((await app.call('me/look',{cookie:a,method:'PUT',input})).status,200);
  await app.restart();
  const again = await app.login(app.accounts[0]);
  assert.deepEqual(((await app.call('room',{cookie:again})).body as {look:unknown}).look,input);
  assert.equal(((await app.call('room',{cookie:b})).body as {look:unknown}).look,undefined);
});
