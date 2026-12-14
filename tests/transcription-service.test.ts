import assert from 'node:assert/strict';
import test from 'node:test';
import { createTranscriptions } from '../apps/server/transcription.ts';
import { sampleWebm } from './helpers.ts';

const audio = sampleWebm();
const row = {id: 'attachment', storageKey: 'synthetic', bytes: audio.length, mime: 'audio/webm'};
const store = {transcriptionSource: async () => row};
const media = {readVoice: async () => Buffer.from(audio)};
const expiry = () => new Date(Date.now() + 60_000);

test('仅相同会话与消息可合并，单个页面离开不取消其他等待者，结果不缓存', async () => {
  const answer = Promise.withResolvers<string>();
  const started = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const service = createTranscriptions(store, media, async (_, signal) => {
    ++calls;
    started.resolve(signal);
    return answer.promise;
  });
  const first = new AbortController(), other = new AbortController();
  const run = (client = other) => service.run('a', 'session', expiry(), 1, client.signal);
  const pending = run(first);
  const signal = await started.promise;
  await assert.rejects(service.run('b', 'other', expiry(), 1, other.signal), { status: 429 });
  const waiters = [run(), run(), run()];
  await assert.rejects(run(), {status: 429});
  first.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  assert.equal(signal.aborted, false);
  waiters.push(run());
  answer.resolve('合成结果');
  assert.deepEqual(await Promise.all(waiters), Array(4).fill('合成结果'));
  assert.equal(calls, 1);
  assert.equal(await run(), '合成结果');
  assert.equal(calls, 2);
});

test('读取后重查登录及绑定，回执后再次检查，不依赖撤回和退出事件', async () => {
  for (const stage of [2, 3]) {
    for (const reason of ['unauthorized', 'missing', 'changed']) {
      let checks = 0, calls = 0;
      const source = {transcriptionSource: async () => {
        if (++checks !== stage) return row;
        if (reason === 'unauthorized') return 'unauthorized' as const;
        if (reason === 'missing') return null;
        return { ...row, id: 'other' };
      }};
      const service = createTranscriptions(source, media, async () => { ++calls; return '结果'; });
      await assert.rejects(service.run('a', 'one', expiry(), 1, new AbortController().signal),
        { status: reason === 'unauthorized' ? 401 : 404 });
      assert.equal(calls, stage === 2 ? 0 : 1);
    }
  }
});

test('超时、会话到期或服务关闭后立即结束等待，适配器未停止前不能叠加调用', async () => {
  for (const reason of ['timeout', 'expired', 'close']) {
    const answer = Promise.withResolvers<string>();
    const started = Promise.withResolvers<AbortSignal>();
    const service = createTranscriptions(store, media, async (_, signal) => {
      started.resolve(signal);
      return answer.promise;
    }, reason === 'timeout' ? 30 : 12_000);
    const until = reason === 'expired' ? new Date(Date.now() + 30) : expiry();
    const run = (at: Date) => service.run('a', 'session', at, 1, new AbortController().signal);
    const pending = run(until);
    const signal = await started.promise;
    if (reason === 'close') service.close();
    await assert.rejects(pending, {status: reason === 'close' ? 503 : reason === 'expired' ? 401 : 504});
    assert.equal(signal.aborted, true);
    await assert.rejects(run(expiry()), {status: reason === 'close' ? 503 : 429});
    answer.resolve('过期数据');
  }
});

test('失败和中止后清空读取的副本，超限前置，保留已保存的原件', async () => {
  const copies: Buffer[] = [];
  const source = {readVoice: async () => {
    const copy = Buffer.from(audio);
    copies.push(copy);
    return copy;
  }};
  const service = createTranscriptions(store, source, async () => { throw Error(); });
  const run = () => service.run('a','one',expiry(),1,new AbortController().signal);
  for (let i = 0; i < 5; i++) await assert.rejects(run(), {status: 502});
  await assert.rejects(run(), {status: 429});
  assert.equal(copies.length,5);
  const started=Promise.withResolvers<void>(), result=Promise.withResolvers<string>();
  const pending = createTranscriptions(store,source,async () => { started.resolve(); return result.promise; });
  const task=pending.run('a','one',expiry(),1,new AbortController().signal);
  await started.promise;
  assert.deepEqual(copies[5],audio);
  pending.recall(1);
  await assert.rejects(task,{status:404});
  result.resolve('不会返回');
  assert.ok(copies.every(copy=>copy.every(x=>x===0)));
  assert.deepEqual(audio,sampleWebm());
});

test('电脑不在线不读原声、不扣识别次数，恢复只执行新的点按', async () => {
  let ready=false, reads=0, calls=0;
  const convert=Object.assign(async()=>{calls++;return '合成';},{available:()=>ready});
  const service=createTranscriptions(store,{readVoice:async()=>{reads++;return Buffer.from(audio);}},convert);
  const press=()=>service.run('a','one',expiry(),1,new AbortController().signal);
  for(let i=0;i<6;i++) await assert.rejects(press(),{status:503});
  ready=true;
  await new Promise(r=>setImmediate(r));
  assert.deepEqual([reads,calls],[0,0]);
  assert.equal(await press(),'合成');
  assert.deepEqual([reads,calls],[1,1]);
  service.close();
});
