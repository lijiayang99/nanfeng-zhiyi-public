import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { tokenDigest } from '../apps/server/store.ts';
import { acceptClip } from '../apps/server/video/receipt.ts';
import type { Room, Message } from '../packages/contracts/chat.ts';
import { boot, sampleWebm } from './helpers.ts';
import { videoUploadScope } from '../apps/server/video/upload-route.ts';

type App = Awaited<ReturnType<typeof boot>>;
const limit = { timeout: 60_000 };

async function publish(app: App, cookie: string, payload: {body: string} | {attachmentId: string}) {
  const message = await app.call('room/messages', { cookie, method: 'POST',
    input: { clientMessageId: crypto.randomUUID(), ...payload, replyPolicy: 'human-only' } });
  assert.equal(message.status, 201);
  return (message.body as Message).seq;
}

async function voice(app: App, cookie: string) {
  const upload = await app.call('room/attachments?kind=audio', {
    cookie, method: 'POST', raw: sampleWebm(), contentType: 'audio/webm',
  });
  assert.equal(upload.status, 201);
  const { id } = (upload.body as {attachment: {id: string}}).attachment;
  return { id, seq: await publish(app, cookie, { attachmentId: id }) };
}

async function request(app: App, cookie: string, member: string, seq: number | string,
  options: { scope?: string; body?: string; query?: string; signal?: AbortSignal } = {}) {
  const path = '/api/room/messages/' + seq + '/transcription' + (options.query ?? '');
  const scope = options.scope ?? ((await app.call('room', {cookie})).body as Room).transcriptionScope;
  const headers: Record<string, string> = { Cookie: cookie, Origin: app.origin };
  if (member) headers['X-NF-Member'] = member;
  if (scope) headers['X-NF-Transcription-Scope'] = scope;
  const response = await fetch(app.origin + path, {
    method: 'POST', headers,
    body: options.body, signal: options.signal,
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  return { status: response.status, body: await response.json() };
}

async function flags(app: App, cookie: string, enabled: boolean) {
  let scope: string | undefined;
  for (const [path, method] of [['room', 'GET'], ['session/resume', 'POST']]) {
    const res = await app.call(path, { cookie, method });
    assert.equal(res.status, 200);
    const room = res.body as Room;
    assert.equal('transcriptionScope' in room, enabled);
    if (enabled) {
      assert.match(room.transcriptionScope!, /^[a-zA-Z0-9_-]{43}$/);
      assert.notEqual(room.transcriptionScope, room.textScope);
      scope ??= room.transcriptionScope;
      assert.equal(room.transcriptionScope, scope);
    }
  }
  return scope;
}

test('转写默认关闭，恢复会话时也不提供入口', limit, async t => {
  const app = await boot();
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]);
  await flags(app, a, false);
  assert.deepEqual(await request(app, a, 'a', 1), { status: 503, body: {error: 'transcription_disabled'} });
});

test('只收当前身份指定的单条已发布语音，不读取外部地址或改写聊天', limit, async t => {
  const inputs: unknown[] = [];
  const app = await boot({ transcribe: async input => {
    inputs.push({...input, audio: Buffer.from(input.audio)});
    return '  合成转写  ';
  } });
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]), b = await app.login(app.accounts[1]);
  await flags(app, a, true);
  const { id, seq } = await voice(app, a);
  const path = 'room/messages/' + seq + '/transcription';
  assert.equal((await app.call(path, { cookie: a, method: 'POST' })).status, 401);
  assert.equal((await app.call(path, { cookie: b, method: 'POST', origin: 'https://other.invalid' })).status, 403);
  assert.equal((await request(app, '', 'b', seq)).status, 401);
  assert.equal((await request(app, a, 'b', seq)).status, 401);
  for (const bad of [0, -1, '01', '2147483648', id]) assert.equal((await request(app, b, 'b', bad)).status, 400);
  assert.equal((await request(app, b, 'b', seq, { query: '?url=forbidden' })).status, 400);
  assert.equal((await request(app, b, 'b', seq, { body: '{"seq":1}' })).status, 400);
  assert.equal((await request(app, b, 'b', seq + 1)).status, 404);
  const textSeq = await publish(app, a, {body: '只给真人'});
  assert.equal((await request(app, b, 'b', textSeq)).status, 404);
  const bad = sampleWebm(true);
  const old = await app.store().createAttachment({ uploaderId: 'a', kind: 'audio', mime: 'audio/webm',
    width: null, height: null, bytes: bad.length, storageKey: await app.media.save(bad, 'webm') });
  const legacySeq = await publish(app, a, {attachmentId: old.id});
  assert.equal((await request(app, b, 'b', legacySeq)).status, 415);
  assert.equal(inputs.length, 0);
  const history = await app.call('room/messages', {cookie: b});
  assert.deepEqual(await request(app, b, 'b', seq), { status: 200, body: { seq, text: '合成转写' } });
  assert.deepEqual(inputs, [{ audio: sampleWebm(), mime: 'audio/webm' }]);
  assert.deepEqual((await app.call('room/messages', {cookie: b})).body, history.body);
  const attachment = await app.store().attachment(id, 'a');
  await app.media.remove(attachment!.storageKey);
  assert.equal((await request(app, a, 'a', seq)).status, 404);
  assert.equal(inputs.length, 1);
});

test('限流按账号累计，失败脱敏，切换同账号会话不能绕开上限', limit, async t => {
  let calls = 0;
  const app = await boot({ transcribe: async () => {
    ++calls;
    if (calls === 1) throw new Error('合成供应商私有诊断');
    return ['', ' ', 'x'.repeat(4001), '\u0000', 'ok'][calls - 1] ?? '另一位';
  } });
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]), b = await app.login(app.accounts[1]);
  const { seq } = await voice(app, b);
  for (let i = 0; i < 4; ++i) {
    assert.deepEqual(await request(app, a, 'a', seq), { status: 502, body: {error: 'transcription_failed'} });
  }
  assert.equal((await request(app, a, 'a', seq)).status, 200);
  const second = await app.login(app.accounts[0]);
  assert.deepEqual(await request(app, second, 'a', seq), { status: 429, body: {error: 'transcription_busy'} });
  assert.equal(calls, 5);
  assert.deepEqual(await request(app, b, 'b', seq), { status: 200, body: {seq, text: '另一位'} });
});

test('撤回、注销、其他设备踢出和客户端离开都取消在途识别，丢弃迟到回执', limit, async t => {
  let started = Promise.withResolvers<AbortSignal>();
  let answer = Promise.withResolvers<string>();
  const app = await boot({ transcribe: async (_, signal) => {
    started.resolve(signal);
    return answer.promise;
  } });
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]);
  for (const action of ['recall', 'logout', 'other', 'disconnect', 'switch']) {
    const b = await app.login(app.accounts[1]);
    const second = await app.login(app.accounts[1]);
    const { seq } = await voice(app, a);
    started = Promise.withResolvers<AbortSignal>();
    answer = Promise.withResolvers<string>();
    const client = new AbortController();
    const pending = request(app, b, 'b', seq, { signal: client.signal });
    const signal = await started.promise;
    assert.equal((await request(app, second, 'b', seq)).status, 429);
    assert.equal((await request(app, b, 'b', seq + 1)).status, 429);
    if (action === 'disconnect') {
      const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), {once: true}));
      client.abort();
      await assert.rejects(pending, { name: 'AbortError' });
      await cancelled;
    } else {
      const path = action === 'switch' ? 'session' : action === 'recall' ? 'room/messages/' + seq : action === 'logout' ? 'session' : 'session/others';
      const cookie = action === 'recall' ? a : action === 'logout' || action === 'switch' ? b : second;
      const change = action === 'switch' ? {method: 'POST', input: app.accounts[0]} : {method: 'DELETE'};
      assert.equal((await app.call(path, { cookie, ...change })).status, 200);
      assert.deepEqual(await pending, action === 'recall'
        ? { status: 404, body: {error:'voice_not_found'} }
        : { status: 401, body: {error:'unauthorized'} });
    }
    assert.equal(signal.aborted, true);
    answer.resolve('撤销后才到达的内容');
    if (action === 'recall') assert.equal((await request(app, b, 'b', seq)).status, 404);
  }
});

test('登录、恢复和读房间只给当前会话的独立凭证，换登录或重用其他功能的凭证都不能识别', limit, async t => {
  let calls = 0;
  const app = await boot({transcribe: async () => { ++calls; return '仅本次显示'; }});
  t.after(app.cleanup);
  const login = await app.call('session', {method: 'POST', input: app.accounts[0]});
  assert.equal(login.status, 200);
  const first = login.headers.getSetCookie()[0].split(';')[0];
  const scope = await flags(app, first, true);
  assert.equal((login.body as Room).transcriptionScope, scope);
  const room = (await app.call('room', {cookie:first})).body as Room;
  const second = await app.login(app.accounts[0]);
  const other = await app.login(app.accounts[1]);
  const secondScope = await flags(app, second, true);
  const otherScope = await flags(app, other, true);
  const {seq} = await voice(app, first);
  assert.notEqual(scope, secondScope);
  assert.notEqual(scope, otherScope);
  assert.equal((await request(app, second, 'a', seq, {scope})).status, 401);
  assert.equal((await request(app, other, 'b', seq, {scope})).status, 401);
  assert.equal((await request(app, first, '', seq, {scope})).status, 401);
  for (const hint of ['', 'bad', secondScope, otherScope, room.textScope, videoUploadScope(first.split('=')[1],'a')]) {
    assert.equal((await request(app, first, 'a', seq, {scope: hint})).status, 401);
  }
  assert.equal(calls, 0);
  assert.deepEqual(await request(app, first, 'a', seq, {scope}), {status:200,body:{seq,text:'仅本次显示'}});
  const snapshot = join(app.dir, 'snapshot');
  await mkdir(snapshot, {mode:0o700});
  await app.store().snapshot(app.mediaRoot, snapshot);
  const records = await readFile(join(snapshot, 'room.jsonl'), 'utf8');
  assert.doesNotMatch(records, /仅本次显示|transcriptionScope/);
  assert.equal(records.includes(scope!), false);
  await app.restart();
  assert.equal(await flags(app, first, true),scope);
  const history = await app.call('room/messages', {cookie:other});
  assert.equal(history.status,200);
  assert.doesNotMatch(JSON.stringify(history.body), /仅本次显示|transcriptionScope/);
  assert.equal(calls, 1);
  assert.equal((await request(app, first, 'a', seq, {scope})).status, 200);
  assert.equal(calls, 2);
});

test('同一房间的短片与语音权限分别校验，短片可以发布、播放、撤回，不能当语音转写', limit, async t => {
  const pending = await mkdtemp(join(tmpdir(), 'nf-pending-'));
  t.after(() => rm(pending, {recursive:true, force:true}));
  const unavailable = async () => { throw new Error('existing receipt should not need a converter'); };
  let calls = 0;
  const app = await boot({
    transcribe: async () => { ++calls; return '语音内容'; },
    delivery: {pending, daemon: {
      begin: unavailable, append: unavailable, status: unavailable, process: unavailable, abandon: unavailable,
    }},
  });
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[0]);
  const room = (await app.call('session/resume', {cookie, method:'POST'})).body as Room;
  assert.ok(room.videoScope && room.transcriptionScope);
  assert.notEqual(room.videoScope, room.transcriptionScope);
  const digest = tokenDigest(cookie.split('=')[1]);
  const ticket = {id:crypto.randomUUID(), requestId:crypto.randomUUID()};
  const start = await app.store().videoDecision(digest, ticket, {kind:'begin',expiresAt:Date.now()+60_000});
  assert.equal(start.state, 'waiting');
  const video = Buffer.from('synthetic-video');
  acceptClip(pending, app.dir, digest, ticket, {
    video, cover:Buffer.from('cover'), width:480, height:640, durationMs:2000, hasAudio:true,
  });
  const send = (scope:string) => fetch(app.origin + '/api/room/video-uploads/' + ticket.id + '/send', {
    method:'POST', headers:{ Cookie:cookie, Origin:app.origin, 'X-NF-Member':'a',
      'X-NF-Video-Scope':scope, 'X-NF-Video-Request-Id':ticket.requestId },
  });
  assert.equal((await send(room.transcriptionScope)).status, 401);
  const sent = await send(room.videoScope);
  assert.equal(sent.status, 200);
  const {seq} = await sent.json() as {seq:number};
  const clip = 'room/videos/' + ticket.id;
  assert.deepEqual((await app.call(clip, {cookie})).body, video);
  assert.equal((await request(app, cookie, 'a', seq)).status, 404);
  const recording = await voice(app, cookie);
  assert.equal((await request(app, cookie, 'a', recording.seq, {scope:room.videoScope})).status, 401);
  assert.equal(calls, 0);
  assert.equal((await app.call('room/messages/' + seq, {cookie,method:'DELETE'})).status, 200);
  assert.equal((await app.call(clip, {cookie})).status, 404);
  assert.equal((await request(app, cookie, 'a', recording.seq)).status, 200);
  assert.equal(calls, 1);
});

test('服务关闭中断未完成识别，迟到内容不会出现在重启后的历史中', limit, async t => {
  const started = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<string>();
  const app = await boot({transcribe: async (_, signal) => {
    started.resolve(signal);
    return late.promise;
  }});
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[0]);
  const {seq} = await voice(app, cookie);
  const pending = request(app, cookie, 'a', seq);
  const signal = await started.promise;
  const [result] = await Promise.all([pending, app.restart()]);
  assert.equal(signal.aborted, true);
  assert.deepEqual(result, {status:503,body:{error:'transcription_disabled'}});
  late.resolve('关机时迟到');
  const history = await app.call('room/messages', {cookie});
  assert.equal(history.status, 200);
  assert.doesNotMatch(JSON.stringify(history.body), /关机时迟到/);
});
