import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createVideoUpload, VideoUploadError, type VideoUploadTransport } from '../apps/web/application/videoUpload.ts';
import { VIDEO_CHUNK_BYTES as CHUNK, VIDEO_INPUT_BYTES as LIMIT, type VideoUploadStart } from '../packages/contracts/video-upload.ts';

const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const rejects = (code: VideoUploadError['code']) => (error: unknown) => error instanceof VideoUploadError && error.code === code;
const fault = (code: string, offset?: number) => Object.assign(new Error(code), { code, offset });

function sample() {
  return Buffer.concat([Buffer.alloc(CHUNK, 1), Buffer.alloc(CHUNK, 2), Buffer.from([3, 4, 5])]);
}

function memoryStaging() {
  const id = randomUUID();
  const calls: string[] = [], starts: VideoUploadStart[] = [], chunks: Buffer[] = [], sentBuffers: ArrayBuffer[] = [];
  let offset = 0;
  let closed = false;
  const state = () => ({ id, offset, bytes: starts[0].bytes, expiresAt: 1710000000000, ready: offset === starts[0].bytes });
  const transport: VideoUploadTransport = {
    async begin(input) {
      calls.push('begin');
      starts.push({ ...input });
      assert.deepEqual(input, starts[0]);
      return state();
    },
    async status(currentId) {
      calls.push('status');
      assert.equal(currentId, id);
      if (closed) throw fault('gone');
      return state();
    },
    async append(currentId, at, data, sha) {
      calls.push('append:' + at);
      assert.equal(currentId, id);
      assert.equal(at, offset);
      assert.equal(data.byteLength, Math.min(CHUNK, starts[0].bytes - offset));
      const copy = Buffer.from(new Uint8Array(data));
      assert.equal(hash(copy), sha);
      sentBuffers.push(data);
      chunks.push(copy);
      offset += copy.length;
      if (offset === starts[0].bytes) assert.equal(hash(Buffer.concat(chunks)), starts[0].sha256);
      return state();
    },
    async abandon(currentId) {
      calls.push('abandon');
      assert.equal(currentId, id);
      closed = true;
      chunks.length = 0;
    },
  };
  return { id, calls, starts, chunks, sentBuffers, transport, state };
}

test('只在本人明确发送后读文件，重复确认同号，1 MiB 分片与整件摘要吻合', async () => {
  const server = memoryStaging();
  const session = new AbortController();
  const upload = createVideoUpload(server.transport, session.signal);
  const data = sample(), file = new Blob([data]);
  assert.deepEqual(server.calls, []);
  assert.equal(upload.getProgress(), undefined);
  const first = upload.send(file);
  assert.equal(upload.send(file), first);
  await assert.rejects(upload.send(new Blob([data])), rejects('busy'));
  const ready = await first;
  assert.deepEqual(ready, server.state());
  assert.equal(ready.ready, true);
  assert.equal(server.starts[0].sha256, hash(data));
  assert.deepEqual(server.calls, ['begin', 'append:0', 'append:' + CHUNK, 'append:' + 2 * CHUNK]);
  assert.deepEqual(Buffer.concat(server.chunks), data);
  for (const array of server.sentBuffers) assert.ok(new Uint8Array(array).every(byte => byte === 0));
  assert.deepEqual(await upload.send(new Blob([data])), ready);
  assert.equal(server.calls.at(-1), 'status');
  assert.equal(server.starts.length, 1);
});

test('创建和末片回执各丢一次，同一尝试号恢复，不重写已确认分片', async () => {
  const server = memoryStaging();
  const data = sample();
  const upload = createVideoUpload({
    ...server.transport,
    async begin(input, signal) {
      const receipt = await server.transport.begin(input,signal);
      if (server.starts.length === 1) throw new TypeError('synthetic lost response');
      return receipt;
    },
    async append(id, at, piece, sha, signal) {
      const receipt = await server.transport.append(id,at,piece,sha,signal);
      if (at === 2 * CHUNK) throw new TypeError('synthetic lost response');
      return receipt;
    },
  }, new AbortController().signal);
  await assert.rejects(upload.send(new Blob([data])),rejects('transport'));
  assert.equal(upload.getProgress(),undefined);
  const completed=await upload.send(new Blob([data]));
  assert.equal(completed.id,server.id);
  assert.deepEqual(server.starts[0],server.starts[1]);
  assert.deepEqual(server.calls,['begin','begin','append:0','append:'+CHUNK,'append:'+2*CHUNK,'status']);
});

test('断线时停在已确认位置，重选同尺寸错文件不触网，恢复后查真实偏移再续片', async () => {
  const server = memoryStaging();
  let disconnected = true;
  const data = sample();
  const upload = createVideoUpload({
    ...server.transport,
    async status(id,signal) {
      if (disconnected) { server.calls.push('offline-status'); throw new TypeError('offline'); }
      return server.transport.status(id,signal);
    },
    async append(id, at, piece, sha, signal) {
      const receipt=await server.transport.append(id,at,piece,sha,signal);
      if (disconnected && at === CHUNK) throw new TypeError('offline after commit');
      return receipt;
    },
  },new AbortController().signal);
  await assert.rejects(upload.send(new Blob([data])),rejects('transport'));
  assert.equal(upload.getProgress()?.offset, CHUNK);
  assert.deepEqual(server.calls,['begin','append:0','append:'+CHUNK,'offline-status']);
  await assert.rejects(upload.send(new Blob([Buffer.alloc(data.length, 6)])),rejects('wrong_file'));
  await assert.rejects(upload.send(new Blob([Buffer.of(1)])),rejects('wrong_file'));
  assert.equal(server.calls.length,4);
  disconnected=false;
  await upload.send(new Blob([data]));
  assert.deepEqual(server.calls.slice(-2),['status','append:'+2*CHUNK]);
  assert.deepEqual(Buffer.concat(server.chunks),data);
});

test('冲突中的偏移不能越过缺片，单次补查未推进就停，明确重试才续传', async () => {
  const server = memoryStaging();
  let first=true;
  const file=new Blob([sample()]);
  const upload=createVideoUpload({
    ...server.transport,
    async append(id, at, piece, sha, signal) {
      if (first) { first=false; server.calls.push('conflict'); throw fault('conflict',file.size); }
      return server.transport.append(id,at,piece,sha,signal);
    },
  },new AbortController().signal);
  await assert.rejects(upload.send(file),rejects('conflict'));
  assert.deepEqual(server.calls,['begin','conflict','status']);
  assert.equal(upload.getProgress()?.offset,0);
  await upload.send(file);
  assert.deepEqual(server.calls.slice(3),['status','append:0','append:'+CHUNK,'append:'+2*CHUNK]);
});

test('错误编号、倒退偏移、非边界、假完成和不进位回执均中止', async () => {
  for (const patch of [{id:randomUUID()}, {offset:0}, {offset:1}, {ready:true}, {bytes:999}, {expiresAt:-1}]) {
    const server=memoryStaging();
    const upload=createVideoUpload({
      ...server.transport,
      async append(...args) { return {...await server.transport.append(...args) as object,...patch}; },
    },new AbortController().signal);
    await assert.rejects(upload.send(new Blob([sample()])),rejects('invalid_progress'));
    assert.deepEqual(server.calls,['begin','append:0']);
    assert.equal(upload.getProgress()?.offset,0);
  }
  const server=memoryStaging();
  let first=true;
  const data=new Blob([sample()]);
  const upload=createVideoUpload({
    ...server.transport,
    async status(id,signal) {return {...await server.transport.status(id,signal) as object,offset:0};},
    async append(...args) {
      if (!first) throw new TypeError('offline');
      first=false;
      return server.transport.append(...args);
    },
  },new AbortController().signal);
  await assert.rejects(upload.send(data),rejects('invalid_progress'));
  assert.equal(upload.getProgress()?.offset,CHUNK);
});

test('取消时先阻止后续分片，清理已知编号一次，迟到回执不复活', async () => {
  const server=memoryStaging();
  const entered=Promise.withResolvers<AbortSignal>(), reply=Promise.withResolvers<void>();
  const session=new AbortController();
  const upload=createVideoUpload({
    ...server.transport,
    async append(...args) {
      const old=await server.transport.append(...args);
      entered.resolve(args[4]);
      await reply.promise;
      return old;
    },
  },session.signal);
  const file=new Blob([sample()]);
  const pending=upload.send(file);
  const stopped=assert.rejects(pending,rejects('cancelled'));
  const signal=await entered.promise;
  assert.equal(await upload.cancel(),'cancelled');
  assert.equal(await upload.cancel(),'cancelled');
  assert.equal(signal.aborted,true);
  reply.resolve();
  await stopped;
  await assert.rejects(upload.send(file),rejects('cancelled'));
  assert.deepEqual(server.calls,['begin','append:0','abandon']);
  assert.equal(upload.getProgress(),undefined);
  assert.equal(server.chunks.length,0);
});

test('取消尚未确认创建时不重建；仍为原身份的迟到编号只清理一次', async () => {
  const server=memoryStaging();
  const entered=Promise.withResolvers<AbortSignal>(), reply=Promise.withResolvers<void>();
  const upload=createVideoUpload({
    ...server.transport,
    async begin(input,signal) {
      const receipt=await server.transport.begin(input,signal);
      entered.resolve(signal);
      await reply.promise;
      return receipt;
    },
  },new AbortController().signal);
  const file=new Blob([sample()]);
  const stopped=assert.rejects(upload.send(file),rejects('cancelled'));
  const signal=await entered.promise;
  assert.equal(await upload.cancel(),'unconfirmed');
  assert.equal(signal.aborted,true);
  assert.deepEqual(server.calls,['begin']);
  reply.resolve();
  await stopped;
  assert.equal(await upload.cancel(),'cancelled');
  assert.deepEqual(server.calls,['begin','abandon']);
});

test('同账号换登录或身份时，迟到分片回执不能触发重试或跨会话清理', async () => {
  for (const action of ['begin','append'] as const) {
    const server=memoryStaging();
    const session=new AbortController();
    const entered=Promise.withResolvers<AbortSignal>(), reply=Promise.withResolvers<void>();
    const upload=createVideoUpload({
      ...server.transport,
      async begin(input,signal) {
        const receipt=await server.transport.begin(input,signal);
        if(action==='begin'){entered.resolve(signal);await reply.promise;}
        return receipt;
      },
      async append(...args) {
        const receipt=await server.transport.append(...args);
        if(action==='append'){entered.resolve(args[4]);await reply.promise;}
        return receipt;
      },
    },session.signal);
    const file=new Blob([sample()]);
    const stopped=assert.rejects(upload.send(file),rejects('session_changed'));
    const signal=await entered.promise;
    session.abort();
    assert.equal(signal.aborted,true);
    assert.equal(await upload.cancel(),'session_changed');
    reply.resolve();
    await stopped;
    await assert.rejects(upload.send(file),rejects('session_changed'));
    assert.equal(upload.getProgress(),undefined);
    assert.deepEqual(server.calls,action==='begin'?['begin']:['begin','append:0']);
  }
});

test('超限、空文件及发送前取消不接触暂存；失效编号和会话不再重走创建', async () => {
  const server=memoryStaging();
  const upload=createVideoUpload(server.transport,new AbortController().signal);
  await assert.rejects(upload.send(new Blob()),rejects('invalid_file'));
  const one=new Blob([Buffer.alloc(CHUNK)]);
  await assert.rejects(upload.send(new Blob([...Array(LIMIT/CHUNK+1).fill(one)])),rejects('invalid_file'));
  assert.equal(await upload.cancel(),'cancelled');
  await assert.rejects(upload.send(one),rejects('cancelled'));
  assert.deepEqual(server.calls,[]);

  for (const code of ['unauthorized','gone','not_found','checksum'] as const) {
    const staging=memoryStaging();
    const current=createVideoUpload({
      ...staging.transport,
      async append() { staging.calls.push('denied'); throw fault(code); },
    },new AbortController().signal);
    await assert.rejects(current.send(one),rejects(code));
    await assert.rejects(current.send(one),rejects(code));
    assert.deepEqual(staging.calls,['begin','denied']);
    if (code==='unauthorized') assert.equal(await current.cancel(),'session_changed');
    if (code==='gone'||code==='not_found') assert.equal(await current.cancel(),'unconfirmed');
  }
});
