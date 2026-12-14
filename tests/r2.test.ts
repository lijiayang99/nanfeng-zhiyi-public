import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { MAX_IMAGE_BYTES } from '../apps/server/media.ts';
import { parseCallBody, type Attachment, type Message, type MessagePage } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

test('R2 附件：图片重编码去元数据、语音原样保存、鉴权读取与消息绑定', { timeout: 60_000 }, async () => {
  const server = await boot();
  try {
    const { call, login, accounts } = server;
    const [a, b] = await Promise.all(accounts.map(login));
    const jpeg = await sharp({ create: { width: 3000, height: 1000, channels: 3, background: '#f7dfca' } })
      .jpeg().withMetadata({ exif: { IFD0: { Make: 'nan-feng-test' } } }).toBuffer();
    assert.ok((await sharp(jpeg).metadata()).exif, '测试输入应带 EXIF');

    const uploaded = await call('room/attachments?kind=image', { cookie: a, method: 'POST', raw: jpeg, contentType: 'image/jpeg' });
    assert.equal(uploaded.status, 201);
    const image = (uploaded.body as { attachment: Attachment }).attachment;
    assert.equal(image.kind, 'image');
    assert.equal(image.mime, 'image/jpeg');
    assert.equal(image.width, 2048);
    assert.equal(image.height, 683);

    assert.equal((await call(`room/attachments/${image.id}`)).status, 401, '未登录不可读取附件');
    assert.equal((await call(`room/attachments/${image.id}`, { cookie: b })).status, 404, '未发送图片仅上传者可预览');
    const download = await call(`room/attachments/${image.id}`, { cookie: a });
    assert.equal(download.status, 200);
    const meta = await sharp(download.body as Buffer).metadata();
    assert.equal(meta.exif, undefined, '服务端重编码后不应保留 EXIF');
    assert.equal(meta.width, 2048);

    const svg = await call('room/attachments?kind=image', {
      cookie: a, method: 'POST', raw: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), contentType: 'image/svg+xml',
    });
    assert.equal(svg.status, 415, 'SVG 不是支持的图片类型');
    const fake = await call('room/attachments?kind=image', {
      cookie: a, method: 'POST', raw: Buffer.from('<html>hi</html>'), contentType: 'image/png',
    });
    assert.equal(fake.status, 415, '声明类型与真实内容不符时拒绝');
    const oversize = await call('room/attachments?kind=image', {
      cookie: a, method: 'POST', raw: Buffer.alloc(MAX_IMAGE_BYTES + 1), contentType: 'image/jpeg',
    });
    assert.equal(oversize.status, 413);

    const sent = await call('room/messages', { cookie: a, method: 'POST', input: { clientMessageId: randomUUID(), attachmentId: image.id } });
    assert.equal(sent.status, 201);
    const message = sent.body as Message;
    assert.equal(message.bodyType, 'image');
    assert.equal(message.body, null);
    assert.equal(message.attachment?.id, image.id);
    assert.equal((await call(`room/attachments/${image.id}`, { cookie: b })).status, 200, '消息发送后另一人才可读取');
    assert.equal((await call('room/messages', { cookie: a, method: 'POST', input: { clientMessageId: randomUUID(), attachmentId: image.id } })).status, 400, '附件只能绑定一条消息');

    const second = await call('room/attachments?kind=image', { cookie: a, method: 'POST', raw: jpeg, contentType: 'image/jpeg' });
    const secondAttachment = (second.body as { attachment: Attachment }).attachment;
    assert.equal((await call('room/messages', {
      cookie: b, method: 'POST', input: { clientMessageId: randomUUID(), attachmentId: secondAttachment.id },
    })).status, 400, '不能绑定他人上传的附件');

    const audioBytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(128, 7)]);
    const audioUpload = await call('room/attachments?kind=audio', { cookie: b, method: 'POST', raw: audioBytes, contentType: 'audio/webm' });
    assert.equal(audioUpload.status, 201);
    const audio = (audioUpload.body as { attachment: Attachment }).attachment;
    assert.equal(audio.kind, 'audio');
    assert.equal(audio.mime, 'audio/webm');
    assert.equal(audio.bytes, audioBytes.length);
    const audioMessage = await call('room/messages', { cookie: b, method: 'POST', input: { clientMessageId: randomUUID(), attachmentId: audio.id } });
    assert.equal((audioMessage.body as Message).bodyType, 'audio');
    const audioDownload = await call(`room/attachments/${audio.id}`, { cookie: a });
    assert.deepEqual(audioDownload.body as Buffer, audioBytes, '语音按录制内容原样保存');

    const page = (await call('room/messages', { cookie: a })).body as MessagePage;
    assert.deepEqual(page.messages.map(item => item.bodyType), ['image', 'audio']);
    const album = (await call('room/messages?filter=images', { cookie: b })).body as MessagePage;
    assert.deepEqual(album.messages.map(item => item.attachment?.id), [image.id]);

    for (const [owner, seq, item] of [[a,1,image],[b,2,audio]] as const) {
      const key = (await server.store().attachment(item.id, owner === a ? 'a' : 'b'))!.storageKey;
      assert.equal((await call('room/messages/'+seq,{method:'DELETE',cookie:owner})).status,200);
      for (const cookie of [a,b]) assert.equal((await call('room/attachments/'+item.id,{cookie})).status,404);
      await assert.rejects(server.media.read(key));
    }
    const empty = await call('room/messages?filter=images', {cookie:a});
    assert.equal((empty.body as MessagePage).messages.length,0);

    const orphanUploaded = await call('room/attachments?kind=image', { cookie: a, method: 'POST', raw: jpeg, contentType: 'image/jpeg' });
    const orphan = (orphanUploaded.body as { attachment: Attachment }).attachment;
    const keys = await server.store().deleteOrphans(new Date(Date.now() + 1000));
    assert.equal(keys.length, 2, '两个未绑定附件应在清理范围内');
    for (const key of keys) await server.media.remove(key);
    assert.equal((await call(`room/attachments/${orphan.id}`, { cookie: a })).status, 404);
  } finally {
    await server.cleanup();
  }
});

test('R2 通话：信令、接听、挂断、拒绝、超时、忙线、离线与唯一时间线事件', { timeout: 60_000 }, async () => {
  const server = await boot({ ringTimeoutMs: 400 });
  try {
    const { login, accounts, connect } = server;
    const [aCookie, bCookie] = await Promise.all(accounts.map(login));
    const a = connect(aCookie);
    const b = connect(bCookie);
    await Promise.all([a.open(), b.open()]);
    await a.next(event => event.type === 'presence' && event.peerOnline);
    // Drain the "peer offline" presence emitted before the second browser connected.
    await a.next(event => event.type === 'presence' && !event.peerOnline, 100).catch(() => undefined);

    // 接听、SDP/ICE 转发与挂断
    const callId = randomUUID();
    a.send({ type: 'call.invite', callId, media: 'audio' });
    const ringing = await a.next(event => event.type === 'call.ringing');
    assert.equal(ringing.type === 'call.ringing' && ringing.callId, callId);
    const invite = await b.next(event => event.type === 'call.invite');
    assert.equal(invite.type === 'call.invite' && invite.callId, callId);
    if (invite.type === 'call.invite') { assert.equal(invite.media, 'audio'); assert.equal(invite.callerId, 'a'); }
    b.send({ type: 'call.accept', callId });
    const [acceptedA, acceptedB] = await Promise.all([
      a.next(event => event.type === 'call.accepted'), b.next(event => event.type === 'call.accepted'),
    ]);
    if (acceptedA.type === 'call.accepted') assert.deepEqual(acceptedA.iceServers, []);
    assert.equal(acceptedB.type, 'call.accepted');
    a.send({ type: 'call.signal', callId, description: { type: 'offer', sdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' } });
    const offer = await b.next(event => event.type === 'call.signal');
    if (offer.type === 'call.signal') assert.equal(offer.description?.type, 'offer');
    b.send({ type: 'call.signal', callId, candidate: { candidate: 'candidate:1 1 udp 1 127.0.0.1 50000 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
    const candidate = await a.next(event => event.type === 'call.signal');
    if (candidate.type === 'call.signal') assert.equal(candidate.candidate?.sdpMid, '0');
    a.send({ type: 'call.end', callId });
    const [finishedA, finishedB] = await Promise.all([
      a.next(event => event.type === 'call.finished'), b.next(event => event.type === 'call.finished'),
    ]);
    assert.equal(finishedA.type === 'call.finished' && finishedA.outcome, 'answered');
    assert.equal(finishedB.type === 'call.finished' && finishedB.outcome, 'answered');
    const eventMessage = await a.next(event => event.type === 'message');
    if (eventMessage.type !== 'message') throw new Error('missing call timeline message');
    assert.equal(eventMessage.message.bodyType, 'call');
    const callBody = parseCallBody(eventMessage.message.body);
    assert.ok(callBody);
    assert.equal(callBody.outcome, 'answered');
    assert.equal(callBody.media, 'audio');
    assert.equal(typeof callBody.durationMs, 'number');
    assert.equal(eventMessage.message.clientMessageId, callId, '通话事件以 callId 幂等');
    try {
      const extra = await a.next(() => true, 250);
      assert.fail(`重复挂断不应产生事件，却收到 ${JSON.stringify(extra)}`);
    } catch (error) {
      assert.match(String(error), /timed out/, '重复挂断不应产生第二个时间线事件');
    }

    // 拒绝
    const declinedId = randomUUID();
    a.send({ type: 'call.invite', callId: declinedId, media: 'video' });
    await b.next(event => event.type === 'call.invite');
    b.send({ type: 'call.reject', callId: declinedId });
    const rejected = await a.next(event => event.type === 'call.finished');
    assert.equal(rejected.type === 'call.finished' && rejected.outcome, 'declined');
    const declinedMessage = await a.next(event => event.type === 'message');
    if (declinedMessage.type === 'message') assert.equal(parseCallBody(declinedMessage.message.body)?.outcome, 'declined');

    // 超时未接
    const missedId = randomUUID();
    a.send({ type: 'call.invite', callId: missedId, media: 'audio' });
    await b.next(event => event.type === 'call.invite');
    const timedOut = await a.next(event => event.type === 'call.finished', 3000);
    assert.equal(timedOut.type === 'call.finished' && timedOut.outcome, 'missed');
    const missedMessage = await a.next(event => event.type === 'message');
    if (missedMessage.type === 'message') assert.equal(parseCallBody(missedMessage.message.body)?.outcome, 'missed');

    // 忙线
    const busyId = randomUUID();
    a.send({ type: 'call.invite', callId: busyId, media: 'audio' });
    await b.next(event => event.type === 'call.invite');
    a.send({ type: 'call.invite', callId: randomUUID(), media: 'audio' });
    const busy = await a.next(event => event.type === 'call.error');
    assert.equal(busy.type === 'call.error' && busy.code, 'busy');
    b.send({ type: 'call.reject', callId: busyId });
    await a.next(event => event.type === 'call.finished');
    await a.next(event => event.type === 'message');

    // 对方不在线
    await b.close();
    await a.next(event => event.type === 'presence' && !event.peerOnline);
    a.send({ type: 'call.invite', callId: randomUUID(), media: 'audio' });
    const offline = await a.next(event => event.type === 'call.error');
    assert.equal(offline.type === 'call.error' && offline.code, 'offline');

    // 振铃期间对方断线
    const b2 = connect(bCookie);
    await b2.open();
    await a.next(event => event.type === 'presence' && event.peerOnline);
    const dropId = randomUUID();
    a.send({ type: 'call.invite', callId: dropId, media: 'audio' });
    await a.next(event => event.type === 'call.ringing');
    await b2.next(event => event.type === 'call.invite');
    await b2.close();
    const dropped = await a.next(event => event.type === 'call.finished');
    assert.equal(dropped.type === 'call.finished' && dropped.outcome, 'missed');
    const droppedMessage = await a.next(event => event.type === 'message');
    if (droppedMessage.type === 'message') assert.equal(parseCallBody(droppedMessage.message.body)?.outcome, 'missed');

    // 畸形信令被丢弃，连接仍可用
    a.ws.send('not-json');
    a.ws.send(JSON.stringify({ type: 'call.end', callId: 'not-a-uuid' }));
    a.send({ type: 'call.invite', callId: randomUUID(), media: 'audio' });
    const stillOffline = await a.next(event => event.type === 'call.error');
    assert.equal(stillOffline.type === 'call.error' && stillOffline.code, 'offline');
    await a.close();
  } finally {
    await server.cleanup();
  }
});

test('R2 信令消息严格校验', async () => {
  const { parseClientEvent } = await import('../packages/contracts/signaling.ts');
  const callId = randomUUID();
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: 'call.invite', callId, media: 'video' })), { type: 'call.invite', callId, media: 'video' });
  assert.equal(parseClientEvent('not-json'), null);
  assert.equal(parseClientEvent(JSON.stringify({ type: 'call.invite', callId: 'nope', media: 'audio' })), null);
  assert.equal(parseClientEvent(JSON.stringify({ type: 'call.invite', callId, media: 'screen' })), null);
  assert.equal(parseClientEvent(JSON.stringify({ type: 'call.signal', callId })), null);
  assert.equal(parseClientEvent(JSON.stringify({ type: 'unknown', callId })), null);
  assert.equal(parseClientEvent(JSON.stringify({ type: 'call.end', callId, extra: 'x' }))?.type, 'call.end');
  assert.deepEqual(parseClientEvent(JSON.stringify({ type: 'call.signal', callId, candidate: { candidate: 'c', sdpMid: null, sdpMLineIndex: 0 } })), {
    type: 'call.signal', callId, description: undefined,
    candidate: { candidate: 'c', sdpMid: null, sdpMLineIndex: 0, usernameFragment: null },
  });
});
