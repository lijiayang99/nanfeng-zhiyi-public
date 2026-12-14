import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { boot } from './helpers.ts';
import type { Message, MessagePage } from '../packages/contracts/chat.ts';

const socketUrl = (origin: string) => `${origin.replace('http:', 'ws:')}/ws`;
function wsStatus(origin: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(socketUrl(origin), { headers, handshakeTimeout: 3000 });
    ws.on('unexpected-response', (_request, response) => { response.resume(); resolve(response.statusCode!); });
    ws.on('error', reject);
    ws.on('open', () => { ws.terminate(); resolve(101); });
  });
}

test('R1 HTTP / WebSocket auth, ordering, idempotency, logout and restart', { timeout: 30_000 }, async () => {
  const server = await boot();
  try {
    const { origin, call, login, accounts } = server;
    const paths = 'room/messages';
    const first = { clientMessageId: randomUUID(), body: '本地测试 😊' };
    assert.equal((await call('room')).status, 401);
    assert.equal((await call(paths)).status, 401);
    assert.equal((await call(paths, { method: 'POST', input: first })).status, 401);
    assert.equal(await wsStatus(origin, { Origin: origin }), 401);
    assert.equal((await call('session', { method: 'POST', input: { ...accounts[0], login: 'unknown' } })).status, 401);
    const [a, b] = await Promise.all(accounts.map(login));
    assert.equal((await call(paths, { cookie: a, method: 'POST', input: first, origin: 'http://other.invalid' })).status, 403);
    assert.equal(await wsStatus(origin, { Origin: 'http://other.invalid', Cookie: b }), 403);
    assert.equal((await call(paths, { cookie: a, method: 'POST', input: { ...first, origin: 'ai', speakerId: 'b' } })).status, 400);
    assert.equal((await call(`${paths}?after_seq=-1`, { cookie: b })).status, 400);
    const ws = new WebSocket(socketUrl(origin), { headers: { Origin: origin, Cookie: b } });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const pushed = new Promise<string>((resolve, reject) => {
      ws.once('message', data => resolve(JSON.parse(data.toString()).message.body));
      ws.once('error', reject);
    });
    const writes = await Promise.all([a, a, a, b].map(cookie => call(paths, { cookie, method: 'POST', input: first })));
    assert.equal(writes.filter(write => write.status === 201).length, 2);
    assert.equal(writes.filter(write => write.status === 200).length, 2);
    assert.equal(await pushed, first.body);
    assert.equal((await call(paths, { cookie: a, method: 'POST', input: { ...first, body: '不能覆盖' } })).status, 409);
    const page = await call(`${paths}?after_seq=0`, { cookie: b }) as { body: MessagePage };
    assert.deepEqual(page.body.messages.map(message => message.seq), [1, 2]);
    assert.deepEqual(page.body.messages.map(message => message.speakerId).sort(), ['a', 'b']);
    assert.ok(page.body.messages.every(message => message.origin === 'human' && message.bodyType === 'text'));
    const previous = await call(`${paths}?before_seq=2`, { cookie: a }) as { body: MessagePage };
    assert.deepEqual(previous.body.messages.map((message: Message) => message.seq), [1]);
    const closed = new Promise<number>(resolve => ws.once('close', code => resolve(code)));
    assert.equal((await call('session', { cookie: b, method: 'DELETE' })).status, 200);
    assert.equal(await closed, 1008);
    assert.equal(await wsStatus(origin, { Origin: origin, Cookie: b }), 401);
    assert.equal((await call(paths, { cookie: b })).status, 401);
    assert.equal((await call(paths, { cookie: a })).status, 200);
  } finally {
    await server.cleanup();
  }
});

test('messages survive a process restart and the demo accounts stay fixed', { timeout: 30_000 }, async () => {
  const server = await boot();
  try {
    const [a] = await Promise.all(server.accounts.map(server.login));
    assert.equal((await server.call('room/messages', { cookie: a, method: 'POST', input: { clientMessageId: randomUUID(), body: '重启前' } })).status, 201);
    await server.restart();
    assert.deepEqual(await server.store().seedDemo(), []);
    const page = await server.call('room/messages', { cookie: a }) as { body: MessagePage };
    assert.deepEqual(page.body.messages.map(message => message.body), ['重启前']);
  } finally {
    await server.cleanup();
  }
});

test('live cursor never skips a gap or counts a duplicate', async () => {
  const { advanceCursor, mergeMessages } = await import('../packages/contracts/chat.ts');
  const message = (seq: number): Message => ({
    seq, origin: 'human', bodyType: 'text', speakerId: 'a', clientMessageId: randomUUID(),
    body: 'x', attachment: null, createdAt: '',
  });
  const messages = new Map<number, Message>();
  const fourth = message(4);
  mergeMessages(messages, [message(3), fourth, fourth]);
  assert.equal(advanceCursor(1, messages), 1);
  mergeMessages(messages, [message(2)]);
  assert.equal(advanceCursor(1, messages), 4);
  assert.equal(messages.size, 3);
});

test('call state machine rejects invalid transitions', async () => {
  const { transitionCall } = await import('../packages/contracts/calls.ts');
  assert.deepEqual(transitionCall('ringing', 'callee', 'accept'), { phase: 'active' });
  assert.deepEqual(transitionCall('ringing', 'callee', 'reject'), { phase: 'ended', reason: 'declined' });
  assert.deepEqual(transitionCall('ringing', 'caller', 'hangup'), { phase: 'ended', reason: 'canceled' });
  assert.deepEqual(transitionCall('ringing', 'bad' as 'caller', 'timeout'), { phase: 'ended', reason: 'missed' });
  assert.deepEqual(transitionCall('active', 'caller', 'hangup'), { phase: 'ended', reason: 'answered' });
  assert.deepEqual(transitionCall('active', 'callee', 'disconnect'), { phase: 'ended', reason: 'failed' });
  assert.equal(transitionCall('ringing', 'caller', 'accept'), null);
  assert.equal(transitionCall('ringing', 'caller', 'reject'), null);
  assert.equal(transitionCall('active', 'caller', 'accept'), null);
  assert.equal(transitionCall('ended', 'caller', 'hangup'), null);
});

test('身份提示与会话不符时，禁止旧标签读取、投递、退出或建立实时连接',async t=>{
  const server=await boot();
  t.after(server.cleanup);
  const cookie=await server.login(server.accounts[1]);
  const {origin}=server;
  const headers={Origin:origin,Cookie:cookie,'X-NF-Member':'a','Content-Type':'application/json'};
  for(const [path,method] of [['room','GET'],['me/favorites?seqs=1','GET'],['room/messages?filter=favorites','GET'],['room/messages','POST'],['session','DELETE'],['session/resume','POST']]){
    const body=path==='room/messages'?JSON.stringify({body:'同源切换测试',clientMessageId:randomUUID()}):undefined;
    const response=await fetch(origin+'/api/'+path,{method,headers,body});
    assert.equal(response.status,401);
    await response.body?.cancel();
  }
  assert.equal(await wsStatus(origin,{Origin:origin,Cookie:cookie,'Sec-WebSocket-Protocol':'nf-member-a'}),401);
  assert.equal((await server.call('room',{cookie})).status,200);
  assert.deepEqual((await server.store().history(null,null)).messages,[]);
});
