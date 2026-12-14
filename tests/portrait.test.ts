import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import { boot } from './helpers.ts';

type Portraits = Partial<Record<'a' | 'b', string>>;

test('头像按账号隔离、两角色独立、仅同步本人设备并保留选定预设', { timeout: 60_000 }, async t => {
  const app = await boot();
  t.after(() => app.cleanup());
  const { accounts, call, connect, login } = app;
  const [a, aDevice, b] = await Promise.all([login(accounts[0]), login(accounts[0]), login(accounts[1])]);
  const [aSocket, bSocket] = [connect(aDevice), connect(b)];
  await Promise.all([aSocket.open(), bSocket.open()]);
  const read = async (cookie: string) => {
    const response = await call('me/portraits', { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return (response.body as { photos: Portraits }).photos;
  };
  const upload = (cookie: string, role: string, raw: Buffer, contentType = 'image/jpeg') =>
    call('me/portraits/' + role, { cookie, method: 'PUT', raw, contentType });
  const remove = (cookie: string, role: string) => call('me/portraits/' + role, { cookie, method: 'DELETE' });
  const [red, blue] = await Promise.all(['#dd1144', '#1144dd'].map(background =>
    sharp({ create: { width: 384, height: 384, channels: 3, background } })
      .jpeg().withMetadata({ exif: { IFD0: { Make: 'synthetic-photo' } } }).toBuffer()));
  assert.ok((await sharp(red).metadata()).exif);
  const look = { theme: 'leaf', faces: { a: 3, b: 2 }, large: false };
  assert.equal((await call('me/look', { cookie: a, method: 'PUT', input: look })).status, 200);
  await aSocket.next(event => event.type === 'appearance');
  assert.equal((await call('me/portraits')).status, 401);
  assert.equal((await upload('', 'a', red)).status, 401);
  assert.deepEqual(await read(a), {});
  assert.equal((await call('me/portraits?owner=a', { cookie: b })).status, 403);
  assert.equal((await upload(b, 'a?owner=a', red)).status, 403);
  assert.equal((await upload(a, 'c', red)).status, 404);
  assert.equal((await upload(a, 'a', Buffer.from('<svg/>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(a, 'a', Buffer.from('<svg/>'), 'image/png')).status, 415);
  assert.equal((await upload(a, 'a', red, 'image/png')).status, 415);
  assert.equal((await upload(a, 'a', Buffer.alloc(768 * 1024 + 1))).status, 413);
  const oversize = await sharp({ create: { width: 1025, height: 1025, channels: 3, background: '#000' } }).jpeg().toBuffer();
  assert.equal((await upload(a, 'a', oversize)).status, 400);
  const rectangle = await sharp({ create: { width: 300, height: 340, channels: 3, background: '#000' } }).jpeg().toBuffer();
  assert.equal((await upload(a, 'a', rectangle)).status, 400);
  assert.deepEqual(await read(a), {});

  const uploads = await Promise.all([upload(a, 'a', red), upload(aDevice, 'b', blue)]);
  assert.deepEqual(uploads.map(response => response.status), [200, 200]);
  for (let index = 0; index < 2; ++index) {
    assert.deepEqual(await aSocket.next(event => event.type === 'appearance'), { type: 'appearance' });
  }
  await assert.rejects(bSocket.next(event => event.type === 'appearance', 120), /timed out/);
  const initial = await read(aDevice);
  assert.ok(initial.a && initial.b && initial.a !== initial.b);
  assert.deepEqual(await read(a), initial);
  assert.deepEqual(await read(b), {});
  assert.deepEqual(await call('room', { cookie: a }).then(response => (response.body as { look: unknown }).look), look);
  const peerRoom = (await call('room', { cookie: b })).body as object;
  assert.ok(!('photos' in peerRoom));
  assert.ok(!('portraits' in peerRoom));
  const output = Buffer.from(initial.a, 'base64');
  const meta = await sharp(output).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 256);
  assert.equal(meta.exif, undefined);
  assert.ok(output.length <= 96 * 1024);
  assert.equal((await upload(b, 'a', blue)).status, 200);
  assert.deepEqual(await bSocket.next(event => event.type === 'appearance'), { type: 'appearance' });
  assert.deepEqual(await read(a), initial);
  assert.deepEqual(await read(b), { a: initial.b });

  assert.equal((await remove(a, 'a')).status, 200);
  assert.deepEqual(await aSocket.next(event => event.type === 'appearance'), { type: 'appearance' });
  assert.deepEqual(await read(a), { b: initial.b });
  assert.deepEqual(await read(b), { a: initial.b });
  assert.deepEqual(await call('room', { cookie: a }).then(response => (response.body as { look: unknown }).look), look);
  await Promise.all([aSocket.close(), bSocket.close()]);
  await app.restart();
  assert.deepEqual(await read(a), { b: initial.b });

  const archive = join(app.dir, 'archive');
  await mkdir(archive);
  await app.store().snapshot(app.media.root, archive);
  const destination = join(app.dir, 'restored');
  await restore(archive, destination);
  async function restoredPhotos(directory: string) {
    const restored = await openStore(join(directory, 'db'));
    try {
      const session = await restored.pair('a', true);
      return await restored.portraits(tokenDigest(session.token));
    } finally { await restored.close(); }
  }
  assert.deepEqual(await restoredPhotos(destination), { b: initial.b });

  // Model an archive from a server version whose participant rows had no portrait column.
  const snapshotFile = join(archive, 'room.jsonl');
  const legacy = (await readFile(snapshotFile, 'utf8')).trimEnd().split('\n').map(line => {
    const item = JSON.parse(line);
    if (item.table !== 'participants') return line;
    for (const row of item.rows) delete row.portraits;
    return JSON.stringify(item);
  }).join('\n') + '\n';
  await writeFile(snapshotFile, legacy);
  const legacyDestination = join(app.dir, 'restored-legacy');
  await restore(archive, legacyDestination);
  assert.deepEqual(await restoredPhotos(legacyDestination), {});
});
