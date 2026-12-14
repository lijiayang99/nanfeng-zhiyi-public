import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { boot } from './helpers.ts';
import type { MessagePage } from '../packages/contracts/chat.ts';

test('已读逐条确认，仅对方可标记，幂等、重启保留、撤回清除', async t => {
  const app = await boot();
  t.after(() => app.cleanup());
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const socket = app.connect(a);
  await socket.open();
  const read = (cookie: string, seqs: number[]) => app.call('room/reads', {cookie, method:'PUT', input:{seqs}});
  const status = async () => (await app.call('room/reads?seqs=1,2,3', {cookie:a})).body;
  for (const cookie of [a,a,b]) {
    const sent = await app.call('room/messages', {cookie, method:'POST', input:{
      body:'合成留言', clientMessageId:randomUUID(), replyPolicy:'human-only',
    }});
    assert.ok(sent.status < 300);
  }
  assert.equal((await read('', [1])).status, 401);
  assert.equal((await app.call('room/reads?seqs=1')).status, 401);
  for (const ids of [[], [1,-2], [1,1.5], Array(101).fill(1)]) assert.equal((await read(b,ids)).status, 400);
  await app.call('room/messages', {cookie:b});
  await read(a,[1,2]);
  assert.deepEqual(await status(), []);
  assert.equal((await read(b,[2,2,3,999])).status, 200);
  assert.deepEqual(await socket.next(event => event.type === 'read'), {type:'read', seqs:[2]});
  await read(b,[2]);
  assert.deepEqual(await status(), [2]);
  await read(a,[3]);
  assert.deepEqual(await socket.next(event => event.type === 'read'), {type:'read', seqs:[3]});
  await socket.close();
  await app.restart();
  const history = (await app.call('room/messages', {cookie:a})).body as MessagePage;
  assert.deepEqual(history.messages.map(m => m.readByPeer), [false,true,true]);
  assert.equal((await app.call('room/messages/2',{cookie:a, method:'DELETE'})).status, 200);
  await read(b,[2]);
  assert.deepEqual(await status(), [3]);
});
