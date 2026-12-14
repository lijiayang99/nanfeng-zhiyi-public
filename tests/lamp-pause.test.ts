import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { DutyState } from '../packages/contracts/duty.ts';
import type { Message } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

async function fixture(t: TestContext, options: Parameters<typeof boot>[0] = {}) {
  const app = await boot(options);
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const get = async (cookie:string) => {
    const response = await app.call('room/duty', {cookie});
    assert.equal(response.status,200);
    return response.body as DutyState;
  };
  const put = (cookie:string,path:string,input:unknown) => app.call(path,{cookie,method:'PUT',input});
  const pause = (cookie:string,paused:boolean,pauseRevision:number) =>
    put(cookie,'room/duty/pause',{paused,pauseRevision});
  const say = async (body:string) => {
    const response = await app.call('room/messages',{cookie:a,method:'POST',
      input:{clientMessageId:crypto.randomUUID(),body,replyPolicy:'allow-ai'}});
    assert.equal(response.status,201);
    return response.body as Message;
  };
  const history = async () => (await app.store().history(null,null)).messages;
  return {app,a,b,get,put,pause,say,history};
}

test('双方共用暂停开关，校验身份与版本，保留各自设置，恢复后在线双方继续关灯', {timeout:20_000}, async t=>{
  const {app,a,b,get,put,pause,history} = await fixture(t);
  const sa=app.connect(a), sb=app.connect(b);
  await Promise.all([sa.open(),sb.open()]);
  const path='room/duty/pause';
  const initial=await get(a);
  assert.equal(initial.paused,false);
  assert.equal(initial.pauseRevision,0);
  assert.equal((await pause('',true,0)).status,401);
  assert.equal((await app.call(path,{cookie:a,method:'PUT',origin:'https://invalid.example',
    input:{paused:true,pauseRevision:0}})).status,403);
  for (const input of [{}, {paused:true}, {paused:1,pauseRevision:0}, {paused:true,pauseRevision:'0'},
    {paused:true,pauseRevision:-1}, {paused:true,pauseRevision:0.5}, {paused:true,pauseRevision:2147483648},
    {paused:true,pauseRevision:0,owner:'b'}]) assert.equal((await put(a,path,input)).status,400);
  const broadcast = async ()=>{
    for (const s of [sa,sb]) assert.deepEqual(await s.next(e=>e.type==='duty'),{type:'duty'});
  };
  for (const [cookie,name] of [[a,'甲'],[b,'乙']]) {
    const revision=(await get(cookie)).profile.revision;
    assert.equal((await put(cookie,'me/lamp',{nickname:name,learning:true,revision})).status,200);
    await broadcast();
    assert.equal((await put(cookie,'me/duty',{mode:'always',note:name+'的合成留言'})).status,200);
    await broadcast();
  }
  assert.equal((await get(a)).peer.active,true);
  const result=await pause(a,true,0);
  assert.equal(result.status,200);
  await broadcast();
  assert.deepEqual(result.body,await get(a));
  for (const [cookie,name] of [[a,'甲'],[b,'乙']]) {
    const state=await get(cookie);
    assert.equal(state.paused,true);
    assert.equal(state.pauseRevision,1);
    assert.equal(state.me.active,false);
    assert.equal(state.peer.active,false);
    for (const mode of ['hour','always'])
      assert.equal((await put(cookie,'me/duty',{mode,note:'不应覆盖'})).status,409);
    const after=await get(cookie);
    assert.equal(after.note,name+'的合成留言');
    assert.equal(after.profile.nickname,name);
    assert.equal(after.profile.learning,true);
  }
  assert.equal((await pause(b,false,0)).status,409);
  assert.equal((await get(a)).paused,true);
  const resumed=await pause(b,false,1);
  assert.equal(resumed.status,200);
  await broadcast();
  assert.deepEqual(resumed.body,await get(b));
  assert.equal((await pause(a,true,1)).status,409);
  const online=await get(a);
  assert.equal(online.paused,false);
  assert.equal(online.pauseRevision,2);
  assert.deepEqual([online.me.active,online.peer.active],[false,false]);
  for (const input of [{mode:'always'}, {mode:'hour',pauseRevision:0,note:'迟到的开灯'}])
    assert.equal((await put(a,'me/duty',input)).status,409);
  assert.equal((await get(a)).me.active,false);
  assert.equal((await get(a)).note,'甲的合成留言');
  const race=await Promise.all([pause(a,true,2),pause(b,true,2)]);
  assert.deepEqual(race.map(r=>r.status).sort(),[200,409]);
  assert.equal((await get(b)).pauseRevision,3);
  assert.deepEqual(await history(),[]);
  await Promise.all([sa.close(),sb.close()]);
});

test('暂停期间离线计时跨重启与快照保留，恢复后只为新消息发预设留言', {timeout:20_000}, async t=>{
  const grace=350;
  const {app,a,b,get,put,pause,say,history}=await fixture(t,{offlineGraceMs:grace});
  const first=app.connect(a), peer=app.connect(b);
  await Promise.all([first.open(),peer.open()]);
  assert.equal((await put(b,'me/duty',{mode:'always',note:'合成离线留言'})).status,200);
  assert.equal((await pause(a,true,0)).status,200);
  await peer.close();
  await first.next(e=>e.type==='presence'&&!e.peerOnline);
  const since=await app.store().offlineSince('b');
  await delay(grace+100);
  assert.equal((await get(a)).peer.active,false);
  await first.close();
  // Move past three minutes while paused. The harness keeps the shorter synthetic grace.
  const now=Date.now;
  t.mock.method(Date,'now',()=>now()+181_000);
  await app.restart();
  const socket=app.connect(a);
  await socket.open();
  assert.equal(await app.store().offlineSince('b'),since);
  const state=await get(a);
  assert.deepEqual([state.paused,state.pauseRevision,state.me.active,state.peer.active],[true,1,false,false]);
  const stage=join(app.dir,'pause-snapshot'), dest=join(app.dir,'pause-copy');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const jsonl=join(stage,'room.jsonl');
  const snapshot=await readFile(jsonl,'utf8');
  assert.match(snapshot,/"requires":"lamp-pause-v1"/);
  await writeFile(jsonl,'{"requires":"lamp-pause-v1"}\n'+snapshot);
  await assert.rejects(restore(stage,join(app.dir,'bad-copy')));
  await writeFile(jsonl,snapshot);
  await restore(stage,dest);
  const copy=await openStore(join(dest,'db'));
  try {
    const restored=await copy.duty('b');
    assert.deepEqual([restored.paused,restored.pauseRevision,restored.me.active],[true,1,false]);
    assert.equal(restored.note,'合成离线留言');
  } finally { await copy.close(); }
  assert.equal((await put(a,'me/lamp',{nickname:'甲',learning:true,revision:state.profile.revision})).status,200);
  const during=await say('暂停时正常聊天');
  await delay(1_650);
  assert.deepEqual((await history()).map(m=>m.seq),[during.seq]);
  assert.equal((await pause(a,false,1)).status,200);
  assert.equal((await get(a)).count,0);
  const resumed=await get(a);
  assert.deepEqual([resumed.me.active,resumed.peer.active],[false,true]);
  await delay(1_650);
  assert.deepEqual((await history()).map(m=>m.seq),[during.seq]);
  const fresh=await say('恢复后的新来信');
  assert.equal((await get(a)).count,1);
  const reply=await socket.next(e=>e.type==='message'&&e.message.origin==='ai');
  assert.ok(reply.type==='message');
  assert.equal(reply.message.replyTo?.seq,fresh.seq);
  assert.equal(reply.message.body,'合成离线留言');
  assert.deepEqual((await history()).map(m=>m.origin),['human','human','ai']);
  await socket.close();
});

test('暂停立即中断生成，恢复并重新开灯后旧任务仍不能落库或重放', {timeout:20_000}, async t=>{
  const started=Promise.withResolvers<AbortSignal>();
  const late=Promise.withResolvers<string>();
  const finished=Promise.withResolvers<Message|null>();
  const seen:string[]=[];
  t.after(()=>late.resolve('合成清理'));
  const {app,a,b,put,pause,say,history}=await fixture(t,{generate:async (input,signal)=>{
    seen.push(input.text);
    if(seen.length===1){started.resolve(signal);return late.promise;}
    return '合成新回复';
  }});
  const socket=app.connect(a);
  await socket.open();
  const store=app.store();
  const publish=store.publishReply;
  store.publishReply=async (...args)=>{
    const reply=await publish(...args);
    finished.resolve(reply);
    return reply;
  };
  assert.equal((await put(b,'me/duty',{mode:'always'})).status,200);
  const first=await say('合成在途来信');
  const signal=await started.promise;
  assert.equal(signal.aborted,false);
  assert.equal((await pause(b,true,0)).status,200);
  assert.equal(signal.aborted,true);
  assert.equal((await pause(a,false,1)).status,200);
  assert.equal((await put(b,'me/duty',{mode:'always',pauseRevision:2})).status,200);
  late.resolve('合成迟到回复');
  assert.equal(await finished.promise,null);
  assert.deepEqual((await history()).map(m=>m.seq),[first.seq]);
  const digest=tokenDigest((await store.pair('a',true)).token);
  const queued=await store.write(digest,crypto.randomUUID(),{text:'合成尚未开始的任务',attachmentId:null});
  assert.ok('job' in queued && queued.job);
  assert.equal((await pause(a,true,2)).status,200);
  assert.equal((await pause(b,false,3)).status,200);
  assert.equal((await put(b,'me/duty',{mode:'always',pauseRevision:4})).status,200);
  assert.equal(await publish(queued.job),null);
  const next=await say('合成恢复后新消息');
  const reply=await socket.next(e=>e.type==='message'&&e.message.origin==='ai');
  assert.ok(reply.type==='message');
  assert.equal(reply.message.replyTo?.seq,next.seq);
  assert.equal(reply.message.body,'合成新回复');
  assert.deepEqual(seen,[first.body,next.body]);
  assert.deepEqual((await history()).filter(m=>m.origin==='ai').map(m=>m.replyTo?.seq),[next.seq]);
  await socket.close();
});
