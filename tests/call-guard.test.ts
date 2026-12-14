import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { callGuard } from '../apps/server/call-guard.ts';
import { Calls } from '../apps/server/calls.ts';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { ServerEvent } from '../packages/contracts/signaling.ts';

test('异常退出后只收尾未结束通话，保留旧事件，重开及快照还原不重复', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nf-crash-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'db');
  const ids = Array.from({ length: 4 }, () => crypto.randomUUID());
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openStore } from './apps/server/store.ts';
    const [path, ...ids] = process.argv.slice(1);
    const store = await openStore(path);
    await store.seedDemo();
    for (const [i, callId] of ids.entries()) {
      const row = { callId, callerId: 'a', calleeId: 'b', media: 'video' };
      await store.createCall(row);
      if (i === 1) await store.markCallActive(callId);
      if (i === 2) await store.appendCallEvent({ ...row, outcome: 'declined', durationMs: null });
      if (i === 3) await store.endCall(callId, 'missed');
    }
    process.kill(process.pid, 'SIGKILL');
  `, db, ...ids], { timeout: 30_000 });
  assert.equal(child.signal, 'SIGKILL');
  const stage = join(root, 'snapshot');
  const dest = join(root, 'restored');
  await mkdir(stage);
  const verify = async (path: string, snapshot = false) => {
    const store = await openStore(path);
    try {
      const { messages } = await store.history(null, null);
      assert.deepEqual(messages.map(m => m.seq), [1, 2, 3, 4]);
      const events = messages.map(m => JSON.parse(m.body!));
      assert.deepEqual(ids.map(id => events.find(e => e.callId === id)?.outcome), ['failed', 'failed', 'declined', 'missed']);
      assert.ok(events.every(e => e.durationMs === null));
      assert.equal(await store.endCall(ids[1], 'answered', 100), null);
      if (snapshot) await store.snapshot(root, stage);
    } finally { await store.close(); }
  };
  await verify(db, true);
  await verify(db);
  await restore(stage, dest);
  await verify(join(dest, 'db'));
});

test('切换与邀约互斥，接听和断线恢复期间保持保护，发消息照常', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nf-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime = join(root, 'nanfeng');
  const active = join(runtime, 'call.active');
  const switching = join(root, 'nanfeng-switching');
  await mkdir(runtime);
  const store = await openStore();
  t.after(() => store.close());
  await store.seedDemo();
  const events: ServerEvent[] = [];
  const calls = new Calls(store, {
    sendTo: (_, event) => events.push(event), broadcast: event => events.push(event), peerOnline: () => true,
  }, { ringTimeoutMs: 30_000, iceServers: [], callGuard: callGuard(runtime) });
  const id = crypto.randomUUID();
  await mkdir(switching);
  await calls.invite('a', id, 'audio');
  assert.deepEqual(events.pop(), { type: 'call.error', callId: id, code: 'busy' });
  assert.equal(existsSync(active), false);
  const digest = tokenDigest((await store.pair('a', true)).token);
  const written = await store.write(digest, crypto.randomUUID(), { text: '合成', attachmentId: null });
  assert.ok('kind' in written && written.kind === 'inserted');
  await rm(switching, { recursive: true });
  const ringing = calls.invite('a', id, 'video');
  assert.ok(existsSync(active));
  await ringing;
  await calls.accept('b', id);
  await calls.disconnected('a');
  assert.ok(existsSync(active));
  const stage = join(root, 'blocked');
  await mkdir(stage);
  await assert.rejects(store.snapshot(root, stage), /call active/);
  calls.resume('a', id);
  await Promise.all([calls.end('a', id), calls.end('b', id)]);
  assert.equal(existsSync(active), false);
  await calls.invite('b', id, 'audio');
  assert.deepEqual(events.pop(), { type: 'call.error', callId: id, code: 'invalid' });
  assert.equal(existsSync(active), false);
  const { messages } = await store.history(null, null);
  assert.deepEqual(messages.map(m => m.bodyType), ['text', 'call']);
  assert.equal(JSON.parse(messages[1].body!).outcome, 'answered');
});
