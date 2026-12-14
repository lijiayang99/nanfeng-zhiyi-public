import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createTextOutbox, sweepTextOutbox, TEXT_OUTBOX_MAX_AGE, TEXT_OUTBOX_MAX_ITEMS,
  type SubmittedText, type VerifiedTextOutboxSession,
} from '../apps/web/application/textOutbox.ts';
import { currentTextBucket, type TextBucket, type TextOutboxStorage } from '../apps/web/application/textOutboxStorage.ts';

function memoryStorage() {
  const buckets = new Map<string, TextBucket>();
  const storage: TextOutboxStorage = {
    async update(scope, edit) {
      const { next, result } = edit(structuredClone(buckets.get(scope)));
      if (next) buckets.set(scope, structuredClone(next));
      else buckets.delete(scope);
      return result;
    },
    async sweep(now) {
      for (const [scope, bucket] of buckets) {
        const next = currentTextBucket(bucket, now);
        if (next) buckets.set(scope, next);
        else buckets.delete(scope);
      }
    },
  };
  return { storage, buckets };
}

const firstScope = 'test-session-binding-test-1';
const secondScope = 'test-session-binding-test-2';

async function fixture() {
  const { storage, buckets } = memoryStorage();
  let clock = 100_000;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const session: VerifiedTextOutboxSession = {
    key, memberId: 'a', sessionScope: firstScope, remembered: true, expiresAt: clock + TEXT_OUTBOX_MAX_AGE * 3,
  };
  const options = { storage, now: () => clock };
  return {
    storage, buckets, session, options, tick: (elapsed: number) => { clock += elapsed; },
    open: (patch?: Partial<VerifiedTextOutboxSession>) => createTextOutbox({ ...session, ...patch }, options),
  };
}

function text(index = 1): SubmittedText {
  return {
    clientMessageId: '12345678-1234-4123-8123-' + index.toString(16).padStart(12, '0'),
    text: '合成测试文字' + index, replyToSeq: 42, replyPolicy: 'human-only',
  };
}

test('仅可信设备能记住已提交文字，持久化值不含正文、凭据或加密密钥', async () => {
  const { open, buckets, session, options } = await fixture();
  assert.equal(open({ remembered: false }), undefined);
  assert.equal(open({ expiresAt: options.now() }), undefined);
  assert.equal(open({ sessionScope: 'yes' }), undefined);
  const exportable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  assert.equal(open({ key: exportable }), undefined);
  assert.equal(buckets.size, 0);

  const outbox = open()!;
  const original = { ...text(), text: '合成测试文字 🫂' };
  for (const bad of [
    { ...original, media: new Blob(['synthetic image']) }, { ...original, attachmentId: original.clientMessageId },
    { ...original, draft: true }, { ...original, quotedBody: '合成引用正文' }, { ...original, text: '  ' },
    { ...original, text: 'x'.repeat(2001) }, { ...original, text: '文字\uD800' },
    { ...original, replyToSeq: 0 }, { ...original, clientMessageId: '/draft' },
  ]) assert.equal(await outbox.rememberSent(bad), false);
  assert.equal(buckets.size, 0);

  assert.equal(await outbox.rememberSent(original), true);
  const { records: [row] } = buckets.get('a:' + session.sessionScope)!;
  assert.deepEqual(Object.keys(row).sort(), ['ciphertext', 'expiresAt', 'id', 'iv', 'submittedAt']);
  assert.equal(row.iv.length, 12);
  assert.equal(Buffer.from(row.ciphertext).includes(Buffer.from(original.text)), false);
  assert.deepEqual(await open()!.restore(), [original]);
});

test('刷新保持原编号、引用和留言策略，同会话按提交顺序恢复并清理已确认项', async () => {
  const { open, tick, buckets } = await fixture();
  const outbox = open()!;
  const original = text(2);
  assert.equal(await outbox.rememberSent(original), true);
  assert.equal(await outbox.rememberSent({ ...original, replyToSeq: undefined }), false);
  tick(10);
  const another = text(1);
  const pending = outbox.rememberSent(another);
  assert.equal(await outbox.forget([another.clientMessageId]), true);
  assert.equal(await pending, true);
  assert.deepEqual(await open()!.restore(), [original]);
  tick(10);
  assert.equal(await outbox.rememberSent(another), true);
  outbox.close();
  assert.deepEqual(await outbox.restore(), []);
  const reload = open()!;
  assert.deepEqual(await reload.restore(), [original, another]);
  assert.equal(await reload.forget([original.clientMessageId, another.clientMessageId]), true);
  assert.equal(buckets.size, 0);
});

test('同账号新会话和其他账号均不能重放，复制或修改密文也无法解密', async () => {
  const { open, buckets } = await fixture();
  assert.equal(await open()!.rememberSent(text()), true);
  const bucket = buckets.get('a:' + firstScope)!;
  assert.deepEqual(await open({ sessionScope: secondScope })!.restore(), []);
  assert.deepEqual(await open({ memberId: 'b' })!.restore(), []);

  buckets.set('a:' + secondScope, structuredClone(bucket));
  buckets.set('b:' + firstScope, structuredClone(bucket));
  assert.deepEqual(await open({ sessionScope: secondScope })!.restore(), []);
  assert.deepEqual(await open({ memberId: 'b' })!.restore(), []);
  const otherKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  assert.deepEqual(await open({ key: otherKey })!.restore(), []);

  const changed = structuredClone(bucket);
  changed.records[0].expiresAt++;
  buckets.set('a:' + firstScope, changed);
  assert.deepEqual(await open()!.restore(), []);
});

test('到期清扫受提交时限和原会话的较早者约束，且重新打开不续期', async () => {
  const { open, tick, storage, buckets, options } = await fixture();
  const outbox = open()!;
  assert.equal(await outbox.rememberSent(text()), true);
  const short = open({ expiresAt: options.now() + 15, sessionScope: secondScope })!;
  assert.equal(await short.rememberSent(text(2)), true);
  tick(15);
  assert.deepEqual(await short.restore(), []);
  await sweepTextOutbox(storage, options.now());
  assert.equal(buckets.has('a:' + secondScope), false);
  assert.deepEqual(await open()!.restore(), [text()]);
  tick(TEXT_OUTBOX_MAX_AGE - 15);
  await sweepTextOutbox(storage, options.now());
  assert.equal(buckets.size, 0);
  assert.deepEqual(await open()!.restore(), []);
});

test('退出时清掉本会话的正文，并阻止尚未结束的其他标签回写', async t => {
  const { open, buckets } = await fixture();
  const foreground = open()!;
  const otherTab = open()!;
  const nextSession = open({ sessionScope: secondScope })!;
  assert.equal(await foreground.rememberSent(text()), true);
  assert.equal(await nextSession.rememberSent(text(2)), true);

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'encrypt', async (...args: Parameters<SubtleCrypto['encrypt']>) => {
    entered.resolve();
    await release.promise;
    return encrypt(...args);
  });
  const lateSave = otherTab.rememberSent(text(3));
  await entered.promise;
  try { assert.equal(await foreground.retire(), true); }
  finally { release.resolve(); }
  assert.equal(await lateSave, false);
  assert.deepEqual(buckets.get('a:' + firstScope)?.records, []);
  assert.deepEqual(await otherTab.restore(), []);
  assert.deepEqual(await nextSession.restore(), [text(2)]);
});

test('解密进行时另一标签取消后，不再返回该条', async t => {
  const { open } = await fixture();
  const first = open()!;
  const second = open()!;
  assert.equal(await first.rememberSent(text()), true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'decrypt', async (...args: Parameters<SubtleCrypto['decrypt']>) => {
    entered.resolve();
    await release.promise;
    return decrypt(...args);
  });
  const restoring = second.restore();
  await entered.promise;
  try { assert.equal(await first.forget([text().clientMessageId]), true); }
  finally { release.resolve(); }
  assert.deepEqual(await restoring, []);
});

test('队列达到上限也不挤掉较早消息，存储不可用时静默回到内存队列', async () => {
  const { open, session, options } = await fixture();
  const outbox = open()!;
  for (let i = 1; i <= TEXT_OUTBOX_MAX_ITEMS; i++) assert.equal(await outbox.rememberSent(text(i)), true);
  assert.equal(await outbox.rememberSent(text(TEXT_OUTBOX_MAX_ITEMS + 1)), false);
  assert.equal((await outbox.restore()).length, TEXT_OUTBOX_MAX_ITEMS);

  const unavailable: TextOutboxStorage = {
    async update() { throw new Error('quota'); }, async sweep() { throw new Error('unavailable'); },
  };
  const offline = createTextOutbox(session, { ...options, storage: unavailable })!;
  assert.equal(await offline.rememberSent(text()), false);
  assert.deepEqual(await offline.restore(), []);
  await sweepTextOutbox(unavailable);
});

test('同会话跨标签原子限频，永久拒绝跨刷新停止自动重发', async () => {
  const { open, tick } = await fixture();
  const first = open()!, second = open()!;
  assert.equal(await first.rememberSent(text()), true);
  assert.deepEqual((await Promise.all([first.claim(text()), second.claim(text())])).map(claim => claim.state).sort(), ['send', 'wait']);
  assert.equal((await open()!.claim(text())).state, 'wait');
  tick(10_000);
  assert.equal((await second.claim(text())).state, 'send');
  await second.hold(text(), 'permanent');
  tick(10_000);
  assert.equal((await open()!.claim(text())).state, 'stop');
  assert.deepEqual(await open()!.restore(), [{ ...text(), held: 'permanent' }]);
});

test('手动去掉失效引用原子保留同 ID 和策略，其他标签不能认领旧载荷', async () => {
  const { open, tick, buckets } = await fixture();
  const first = open()!, second = open()!;
  const original = text();
  assert.equal(await first.rememberSent(original), true);
  const deadline = buckets.get('a:' + firstScope)?.records[0].expiresAt;
  assert.equal(await first.rewriteWithoutReply(original.clientMessageId), false);
  await first.hold(original, 'reply');
  tick(500);
  assert.equal(await first.rewriteWithoutReply(original.clientMessageId), true);
  assert.equal((await second.claim(original)).state, 'stop');
  const rewritten = { ...original, replyToSeq: undefined };
  await first.hold(original, 'reply');
  assert.deepEqual(await open()!.restore(), [rewritten]);
  assert.equal((await second.claim(rewritten)).state, 'send');
  assert.equal(buckets.get('a:' + firstScope)?.records[0].expiresAt, deadline);
});

test('单条核对区分确实为空和浏览器存储失败', async () => {
  const { open, session, options } = await fixture();
  assert.equal(await open()!.lookup(text().clientMessageId), null);
  const unavailable: TextOutboxStorage = {
    async update() { throw new Error('quota'); }, async sweep() {},
  };
  assert.equal(await createTextOutbox(session, { ...options, storage: unavailable })!.lookup(text().clientMessageId), undefined);
});
