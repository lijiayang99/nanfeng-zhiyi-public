import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Message, MessagePage } from '../packages/contracts/chat.ts';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { boot } from './helpers.ts';

test('只撤回本人消息，保留序号，清除引用原文和双方收藏，重试不能恢复', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const {call, login, accounts} = server;
  const [a,b] = await Promise.all(accounts.map(login));
  const sockets = [server.connect(a),server.connect(b)];
  await Promise.all(sockets.map(s=>s.open()));
  const send = (cookie: string,input: object) => call('room/messages',{method:'POST',cookie,input});
  const recall = (cookie: string, seq=1) => call('room/messages/'+seq,{method:'DELETE',cookie});
  const fave = (cookie: string) => call('me/favorites/1',{method:'PUT',cookie,input:{favorite:true}});
  const input = {clientMessageId:randomUUID(),body:'合成原文'};
  assert.equal((await send(a,input)).status,201);
  assert.equal((await send(b,{...input,body:'保留这条回复',replyToSeq:1})).status,201);
  for (const cookie of [a,b]) assert.equal((await fave(cookie)).status,200);
  assert.equal((await recall('')).status,401);
  assert.equal((await recall(b)).status,403);
  assert.equal((await call('room/messages/1',{method:'DELETE',cookie:a,origin:'https://other.invalid'})).status,403);
  assert.equal((await recall(a)).status,200);
  for (const socket of sockets) {
    assert.deepEqual(await socket.next(e=>e.type==='recall'), {type:'recall',seq:1});
    await socket.close();
  }
  assert.equal((await recall(a)).status,200);
  assert.equal((await fave(b)).status,404);
  assert.equal((await send(b,{...input,clientMessageId:randomUUID(),replyToSeq:1})).status,400);
  assert.equal(((await send(a,input)).body as Message).recalled,true);
  await server.restart();
  assert.deepEqual((await call('room/recalls',{cookie:b})).body,[1]);
  for (const cookie of [a,b]) {
    for (const query of ['?filter=favorites','?q='+encodeURIComponent(input.body)]) {
      assert.deepEqual(((await call('room/messages'+query,{cookie})).body as MessagePage).messages,[]);
    }
    const history = (await call('room/messages',{cookie})).body as MessagePage;
    assert.deepEqual(history.messages.map(m=>m.seq),[1,2]);
    assert.equal(history.messages[0].body,null);
    assert.equal(history.messages[1].body,'保留这条回复');
    assert.equal(history.messages[1].replyTo?.recalled,true);
    assert.ok(!JSON.stringify(history).includes(input.body));
  }
  const callEvent = await server.store().appendCallEvent({callerId:'a',callId:randomUUID(),media:'audio',durationMs:null,outcome:'missed'});
  assert.equal((await recall(a,callEvent!.seq)).status,403);
});

test('撤回拦截排队和在途的小灯回复，也能撤回自己已发的小灯消息', async t => {
  const opened = Promise.withResolvers<void>();
  const completion = Promise.withResolvers<string>();
  const seen: string[] = [];
  const store = await openStore(undefined,Date.now,async ({text}) => {
    seen.push(text);
    if (text==='生成时撤回') { opened.resolve(); return completion.promise; }
    return '已发回复';
  });
  t.after(()=>store.close());
  await store.seedDemo();
  const a = tokenDigest((await store.pair('a',true)).token);
  const b = tokenDigest((await store.pair('b',true)).token);
  await store.changeDuty(b,{mode:'always'});
  async function say(text:string) {
    const result = await store.write(a, randomUUID(),{text,attachmentId:null});
    assert.ok('kind' in result && result.job);
    return result.job;
  }
  const queued = await say('排队中撤回');
  await store.recall(a,queued.trigger);
  assert.equal(await store.publishReply(queued),null);
  assert.equal(seen.length,0);
  const pending = await say('生成时撤回');
  const late = store.publishReply(pending);
  await opened.promise;
  await store.recall(a,pending.trigger);
  completion.resolve('不发布');
  assert.equal(await late,null);
  const published = await store.publishReply(await say('正常来信'));
  assert.ok(published);
  assert.equal(await store.recall(a,published.seq),'forbidden');
  await store.recall(b,published.seq);
  assert.ok((await store.history(null,null)).messages.at(-1)?.recalled);
  assert.equal((await store.duty('b')).me.active,true);
});
