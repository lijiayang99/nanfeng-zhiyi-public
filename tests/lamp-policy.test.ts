import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { WebSocket } from 'ws';
import { DutyTimers } from '../apps/server/duty.ts';
import { openCode, type Generate, type LampInput } from '../apps/server/lamp.ts';
import { Hub } from '../apps/server/realtime.ts';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import type { Message, ReplyPolicy } from '../packages/contracts/chat.ts';
import type { Moment } from '../packages/contracts/moments.ts';
import { boot } from './helpers.ts';

async function fixture(t: TestContext, generate: Generate) {
  const store = await openStore(undefined, Date.now, generate);
  t.after(() => store.close());
  const demo = await store.seedDemo();
  const [alice, bob] = await Promise.all(demo.map(async account => {
    const session = await store.signIn(account.login, account.password);
    assert.ok(session);
    return tokenDigest(session.token);
  }));

  async function say(digest: string, text: string, replyPolicy: ReplyPolicy = 'allow-ai') {
    const result = await store.write(digest, randomUUID(), { text, attachmentId: null, replyPolicy });
    assert.ok('kind' in result);
    return result;
  }

  return { store, alice, bob, say };
}

test('仅为最新符合条件的触发调用小灯，两条独立来信仍各有回复', { timeout: 20_000 }, async t => {
  const inputs: LampInput[] = [];
  const { store, alice, bob, say } = await fixture(t, async input => {
    inputs.push(input);
    return '小灯收到了。';
  });
  await store.changeDuty(bob, { mode: 'always' });
  const first = await say(alice, '这一条有新的可代答来信');
  const second = await say(alice, '这条是当前可代答来信');
  const privateMessage = await say(alice, '这条只给真人', 'human-only');
  assert.ok(first.job && second.job);
  assert.equal(privateMessage.job, undefined);
  assert.equal(await store.publishReply({ ...second.job, trigger: privateMessage.message.seq }), null);
  assert.equal(await store.publishReply(first.job), null);
  assert.equal(inputs.length, 0);

  const reply = await store.publishReply(second.job);
  assert.equal(reply?.replyTo?.seq, second.message.seq);
  assert.equal(await store.publishReply(second.job), null);
  assert.deepEqual(inputs.slice(), [{ text: '这条是当前可代答来信', nickname: '', style: '', memories: [] }]);

  const separate = await say(alice, '过一会儿另发的一条');
  assert.ok(separate.job);
  const replies = await Promise.all([store.publishReply(separate.job), store.publishReply(separate.job)]);
  assert.equal(replies.filter(Boolean).length, 1);
  assert.equal(replies.find(Boolean)?.replyTo?.seq, separate.message.seq);
  assert.equal(inputs.filter(input => input.text === '过一会儿另发的一条').length, 1);
  const visible = (await store.history(null, null)).messages.filter(message => message.origin === 'ai');
  assert.equal(visible.length, 2);
  assert.equal(visible[0].body, visible[1].body);
});

test('撤回、关灯、回忆撤权和关闭学习清空统计均可使在途任务失效', { timeout: 20_000 }, async t => {
  const inputs: LampInput[] = [];
  let generation = Promise.withResolvers<LampInput>();
  let response = Promise.withResolvers<string>();
  const { store, alice, bob, say } = await fixture(t, async input => {
    inputs.push(input);
    generation.resolve(input);
    return response.promise;
  });
  await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname: '测试称呼', learning: true });
  const clientId = randomUUID();
  const sample = { text: '宝宝，合成统计呀', attachmentId: null, replyPolicy: 'allow-ai' as const };
  const sentSample = await store.write(bob, clientId, sample);
  assert.ok('kind' in sentSample);
  const repeated = await store.write(bob, clientId, sample);
  assert.ok('kind' in repeated && repeated.kind === 'existing');
  assert.equal((await store.duty('b')).count, 1);
  assert.doesNotMatch((await store.duty('b')).style, /宝宝|合成统计/);
  for (let i = 0; i < 2; i++) await say(bob, '宝宝，合成统计呀');
  await say(bob, '不可以统计这条', 'human-only');
  await store.recall(bob, sentSample.message.seq);
  assert.equal((await store.duty('b')).count, 3);
  assert.equal((await store.duty('a')).count, 0);
  const moments = await store.changeMoment(alice, {
    kind: 'memory', date: '2026-01-01', title: '海边合成回忆', body: '专门用于测试选中与撤权', shareAI: true,
  });
  assert.ok(Array.isArray(moments));
  const [memory] = moments;
  await store.changeDuty(bob, { mode: 'always' });

  const recalled = await say(alice, '生成之前撤回');
  assert.ok(recalled.job);
  await store.recall(alice, recalled.message.seq);
  assert.equal(await store.publishReply(recalled.job), null);
  assert.deepEqual(inputs, []);

  const invalidate = async (text: string, update: (sequence: number, input: LampInput) => Promise<unknown>) => {
    generation = Promise.withResolvers<LampInput>();
    response = Promise.withResolvers<string>();
    const sent = await say(alice, text);
    assert.ok(sent.job);
    const pending = store.publishReply(sent.job);
    try {
      await update(sent.message.seq, await generation.promise);
    } finally {
      response.resolve('已经失效的合成回复');
    }
    assert.equal(await pending, null);
  };

  await invalidate('生成期间撤回', seq => store.recall(alice, seq));
  await invalidate('生成期间关灯', () => store.changeDuty(bob, { mode: 'off' }));
  await store.changeDuty(bob, { mode: 'always' });
  await invalidate('海边散步', async (_seq, input) => {
    assert.deepEqual(input.memories, ['2026-01-01 海边合成回忆 专门用于测试选中与撤权']);
    const revised = await store.changeMoment(alice, { ...memory, shareAI: false });
    assert.ok(Array.isArray(revised));
  });
  await invalidate('海边再散步', async (_seq, input) => {
    assert.deepEqual(input.memories, []);
    assert.match(input.style, /宝宝/);
    await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname: '测试称呼', learning: false });
  });
  assert.equal((await store.duty('b')).count, 0);
  assert.equal((await store.duty('b')).style, '');
  await say(bob, '关闭后的合成文字');
  assert.equal((await store.duty('b')).count, 0);
  await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname: '测试称呼', learning: true });
  assert.equal((await store.duty('b')).count, 0);
  await say(bob, '重新开启后的首条文字');
  assert.equal((await store.duty('b')).count, 1);
  assert.ok((await store.history(null, null)).messages.every(message => message.origin !== 'ai'));
});

test('模型连接超时保留自设留言，连续默认降级文案可轮换', { timeout: 20_000 }, async t => {
  const timeout = AbortSignal.timeout;
  const deadlines = t.mock.method(AbortSignal, 'timeout', () => timeout(5));
  const transportSignals: AbortSignal[] = [];
  const call = openCode('synthetic', async (_url, options) => {
    const signal = options?.signal;
    assert.ok(signal);
    transportSignals.push(signal);
    await delay(1000, undefined, { signal });
    return Response.json({ choices: [{ message: { content: '超时后还被采用的回复' } }] });
  });
  const { store, alice, bob, say } = await fixture(t, call);
  await store.changeDuty(bob, { mode: 'always', note: '专设合成留言' });
  async function reply(text: string) {
    const sent = await say(alice, text);
    assert.ok(sent.job);
    const received = await store.publishReply(sent.job);
    assert.equal(received?.replyTo?.seq, sent.message.seq);
    return received?.body;
  }
  assert.equal(await reply('首次连接超时'), '专设合成留言');
  assert.equal(await reply('再次连接超时'), '专设合成留言');
  await store.changeDuty(bob, { mode: 'always', note: '' });
  const first = await reply('使用默认预设');
  const next = await reply('下一条仍要等本人回来');
  assert.ok(first && next);
  assert.notEqual(first, next);
  assert.match(first, /小灯/);
  assert.match(next, /小灯/);
  assert.deepEqual(deadlines.mock.calls.map(call => call.arguments), Array.from({ length: 4 }, () => [15_000]));
  assert.deepEqual(transportSignals.map(signal => signal.reason?.name), Array(4).fill('TimeoutError'));
});

test('合成传输超时后交回的正文不会代发', { timeout: 20_000 }, async t => {
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', () => timeout(5));
  let returned = 0;
  let requests = 0;
  const model = openCode('synthetic', async (_url, options) => {
    const data = { choices: [{ message: { content: '超时后迟到的合成正文' } }] };
    const finishLate = async () => {
      await delay(15);
      assert.equal(options?.signal?.reason?.name, 'TimeoutError');
      returned++;
      return data;
    };
    if (++requests === 1) return Response.json(await finishLate());
    const response = Response.json(data);
    t.mock.method(response, 'json', finishLate);
    return response;
  });
  const { store, alice, bob, say } = await fixture(t, model);
  await store.changeDuty(bob, { mode: 'always', note: '合成预设留言' });
  for (const text of ['合成连接超时', '合成正文超时']) {
    const sent = await say(alice, text);
    assert.ok(sent.job);
    const reply = await store.publishReply(sent.job);
    assert.equal(reply?.body, '合成预设留言');
    assert.equal(reply.replyTo?.seq, sent.message.seq);
  }
  assert.equal(returned, 2);
});

test('图片和语音使用预设留言，模型仅见相关获准的两条回忆片段', { timeout: 20_000 }, async t => {
  const inputs: LampInput[] = [];
  const { store, alice, bob, say } = await fixture(t, async input => {
    inputs.push(input);
    return '合成文字答复';
  });
  await store.profile(bob, { revision: (await store.duty('b')).profile.revision, nickname: '合成昵称', learning: true });
  await store.changeDuty(bob, { mode: 'always', note: '合成媒体预设' });
  const linked = await say(alice, '合成关联原文不能提供给模型', 'human-only');
  await say(alice, '合成邻近文本不能提供给模型', 'human-only');
  for (const [date, body, shareAI] of [
    ['2026-01-01', '合成较早的回忆', true],
    ['2026-01-02', '合成第二条回忆', true],
    ['2026-01-03', '合成最新回忆' + '字'.repeat(160) + '超过可读长度', true],
    ['2026-01-04', '合成未授权回忆正文', false],
  ] as const) {
    assert.ok(Array.isArray(await store.changeMoment(bob, { kind: 'memory', date, title: '海边', body, shareAI,
      sourceSeqs: [linked.message.seq] })));
  }
  for (const kind of ['image', 'audio'] as const) {
    const attachment = await store.createAttachment({ uploaderId: 'a', kind, bytes: 12, width: null, height: null,
      mime: kind === 'image' ? 'image/png' : 'audio/ogg', storageKey: randomUUID() });
    const sent = await store.write(alice, randomUUID(), { text: null, attachmentId: attachment.id, replyPolicy: 'allow-ai' });
    assert.ok('kind' in sent && sent.job);
    const reply = await store.publishReply(sent.job);
    assert.equal(reply?.body, '合成媒体预设');
    assert.equal(reply.replyTo?.seq, sent.message.seq);
  }
  assert.deepEqual(inputs, []);
  assert.equal((await store.duty('a')).count, 0);
  assert.equal((await store.duty('b')).count, 0);
  const trigger = await say(alice, '海边');
  assert.ok(trigger.job);
  assert.equal((await store.publishReply(trigger.job))?.body, '合成文字答复');
  assert.deepEqual(inputs, [{ text: '海边', nickname: '合成昵称', style: '', memories: [
    '2026-01-03 海边 ' + [...('合成最新回忆' + '字'.repeat(160))].slice(0, 160).join(''),
    '2026-01-02 海边 合成第二条回忆',
  ] }]);
});

test('到得较晚的旧任务不会顶掉已排队的新触发', { timeout: 20_000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, alice, bob, say } = await fixture(t, async input => '回应：' + input.text);
  const hub = new Hub(store, { ringTimeoutMs: 100_000, iceServers: [] });
  const timers = new DutyTimers(store, hub);
  t.after(async () => { timers.close(); await hub.shutdown(); });
  const observed = Promise.withResolvers<Message | null>();
  const publish = store.publishReply;
  store.publishReply = async (...args) => {
    const result = await publish(...args);
    observed.resolve(result);
    return result;
  };
  await store.changeDuty(bob, { mode: 'always' });
  const older = await say(alice, '应该被新来信合并的触发');
  const latest = await say(alice, '应答最新一条');
  assert.ok(older.job && latest.job);
  timers.schedule(latest.job);
  timers.schedule(older.job);
  t.mock.timers.tick(1500);
  const reply = await observed.promise;
  assert.equal(reply?.replyTo?.seq, latest.message.seq);
  assert.equal(reply?.body, '回应：应答最新一条');
});

for (const album of [false,true]) test('HTTP '+(album?'带相册配图':'普通')+'回忆撤权后取消在途请求，还能正常处理新的来信', { timeout: 20_000 }, async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<string>();
  const inputs: LampInput[] = [];
  t.after(() => late.resolve('合成迟发回信'));
  const app = await boot({ generate: async (input, signal) => {
    inputs.push(input);
    if (input.text === '合成海边撤权触发') { started.resolve(signal); return late.promise; }
    return '合成后续回复';
  } });
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(app.login));
  const put = (cookie: string, path: string, input: unknown) => app.call(path, { cookie, method: 'PUT', input });
  const say = (body: string) => app.call('room/messages', {
    cookie: a, method: 'POST', input: { clientMessageId: randomUUID(), body, replyPolicy: 'allow-ai' },
  });
  const path = album ? 'room/moments/with-album' : 'room/moments';
  const id = randomUUID();
  if (album) {
    const raw = await sharp({create:{width:24,height:20,channels:3,background:'#d66b49'}}).png().toBuffer();
    const result = await app.call('room/album/'+id, {cookie:a,method:'PUT',raw,contentType:'image/png'});
    assert.equal(result.status,201);
  }
  const saved = await put(a, path, {
    ...(album ? {albumPhotoIds:[id]} : {}),
    kind: 'memory', date: '2026-01-01', title: '合成海边回忆', body: '合成获授权内容', shareAI: true,
  });
  assert.equal(saved.status, 200);
  const [memory] = saved.body as Moment[];
  if (album) assert.deepEqual(memory.albumPhotoIds,[id]);
  const socket = app.connect(a);
  await socket.open();
  assert.equal((await put(b, 'me/duty', { mode: 'always' })).status, 200);
  const first = await say('合成海边撤权触发');
  assert.equal(first.status, 201);
  const signal = await started.promise;
  assert.deepEqual(inputs[0].memories, ['2026-01-01 合成海边回忆 合成获授权内容']);
  const revoked = await put(a, path, { ...memory, shareAI: false });
  assert.equal(revoked.status, 200);
  assert.equal(signal.aborted, true);
  late.resolve('合成迟发回信');

  const next = await say('合成海边撤权后的来信');
  assert.equal(next.status, 201);
  const event = await socket.next(item => item.type === 'message' && item.message.origin === 'ai');
  assert.ok(event.type === 'message');
  assert.equal(event.message.replyTo?.seq, (next.body as Message).seq);
  assert.equal(event.message.body, '合成后续回复');
  assert.deepEqual(inputs[1].memories, []);
  const messages = (await app.store().history(null, null)).messages;
  assert.deepEqual(messages.filter(item => item.origin === 'ai').map(item => item.replyTo?.seq), [(next.body as Message).seq]);
  await socket.close();
});

class FakeSocket extends EventEmitter {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  send() {}
  ping() {}
  close() { this.emit('close'); }
  terminate() { this.close(); }
}

test('多设备按账号识别离线满三分钟，任一新设备上线终止在途回复', { timeout: 20_000 }, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const started = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<string>();
  const { store, alice, say } = await fixture(t, async (_input, signal) => {
    started.resolve(signal);
    return response.promise;
  });
  const result = Promise.withResolvers<Message | null>();
  const publish = store.publishReply;
  store.publishReply = async (...arguments_) => {
    const reply = await publish(...arguments_);
    result.resolve(reply);
    return reply;
  };
  const hub = new Hub(store, { ringTimeoutMs: 100_000, iceServers: [] });
  const timers = new DutyTimers(store, hub);
  t.after(async () => {
    response.resolve('测试已结束');
    timers.close();
    await hub.shutdown();
  });
  const grace = 3 * 60_000;
  const offlineRecorded = Promise.withResolvers<number | undefined>();
  const offlineSince = store.offlineSince;
  store.offlineSince = async id => {
    const startedAt = await offlineSince(id);
    offlineRecorded.resolve(startedAt);
    return startedAt;
  };
  hub.onPresence = (id, online) => {
    if (id === 'b') timers.presence(id, online, grace);
  };
  const device = () => {
    const ws = new FakeSocket();
    hub.attach(ws as unknown as WebSocket, { userId: 'b', digest: randomUUID(), expiresAt: Date.now() + 3 * grace });
    return ws;
  };
  const first = device();
  const second = device();
  first.close();
  t.mock.timers.tick(grace);
  assert.equal(hub.online('b'), true);
  assert.equal((await store.duty('b')).me.active, false);
  second.close();
  assert.equal(await offlineRecorded.promise, Date.now());
  await new Promise<void>(resolve => setImmediate(resolve));
  t.mock.timers.tick(grace - 1);
  assert.equal((await say(alice, '三分钟内收到')).job, undefined);
  t.mock.timers.tick(1);
  const sent = await say(alice, '离线三分钟后收到');
  assert.ok(sent.job);
  timers.schedule(sent.job);
  t.mock.timers.tick(1_500);
  const signal = await started.promise;
  device();
  assert.equal(signal.aborted, true);
  assert.equal((await store.duty('b')).me.active, false);
  response.resolve('设备已上线后的旧回复');
  assert.equal(await result.promise, null);
  assert.ok((await store.history(null, null)).messages.every(message => message.origin !== 'ai'));
});
