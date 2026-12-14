import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { boot } from './helpers.ts';
import { tokenDigest } from '../apps/server/store.ts';

const day = 86400;
const resume = 'session/resume';

test('记住登录用持久 Cookie，临时登录不续期，原会话过期后不得恢复', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const { call, accounts } = server;
  const login = (remember: unknown) => call('session', { method: 'POST', input: { ...accounts[0], remember } });
  assert.equal((await login('true')).status, 400);
  const saved = await login(true);
  const header = saved.headers.getSetCookie()[0];
  const cookie = header.split(';')[0];
  const digest = tokenDigest(cookie.split('=')[1]);
  const expected = '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + 365 * day;
  assert.ok(header.endsWith(expected));
  const before = (await server.store().session(digest)).expiresAt;
  assert.equal((await call(resume, { method: 'POST', cookie, origin: 'https://other.invalid' })).status, 403);
  await server.restart();
  const restored = await call(resume, { method: 'POST', cookie });
  assert.equal(restored.status, 200);
  assert.ok(restored.headers.getSetCookie()[0].endsWith(expected));
  assert.ok((await server.store().session(digest)).expiresAt > before);
  const temp = await login(false);
  const short = temp.headers.getSetCookie()[0];
  assert.ok(!/max-age|expires/i.test(short));
  const temporary = short.split(';')[0];
  const key = tokenDigest(temporary.split('=')[1]);
  const first = await server.store().session(key);
  assert.ok(first.expiresAt.getTime() - Date.now() <= day * 1000);
  const check = await call(resume, { method: 'POST', cookie: temporary });
  assert.equal(check.status, 200);
  assert.equal(check.headers.has('set-cookie'), false);
  assert.equal((await call('session/remember', {method: 'PUT', cookie: temporary})).status, 409);
  assert.deepEqual((await server.store().session(key)).expiresAt, first.expiresAt);
  assert.equal((await call('session', { method: 'DELETE', cookie })).status, 200);
  assert.equal((await call(resume, { method: 'POST', cookie })).status, 401);
  assert.equal((await call('room', { cookie: temporary })).status, 200);
});

test('旧登录保留原期限，可直接确认记住。过期登录无法续期', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const { accounts, call, login } = server;
  const [cookie, old] = await Promise.all(accounts.map(login));
  // Build the previous three-column sessions table in the isolated test database.
  await server.restart({ beforeOpen: async () => {
    const db = new PGlite(server.dbPath);
    try {
      await db.exec(`ALTER TABLE sessions DROP COLUMN remembered;
        UPDATE sessions SET expires_at = clock_timestamp() + interval '7 days' WHERE user_id = 'a';
        UPDATE sessions SET expires_at = clock_timestamp() - interval '1 day' WHERE user_id = 'b';`);
    } finally { await db.close(); }
  } });
  const pending = await call(resume, { method: 'POST', cookie });
  assert.equal(pending.status, 200);
  assert.ok(!pending.headers.has('set-cookie'));
  assert.deepEqual((await call('session', { cookie })).body, { remembered: null });
  const saved = await call('session/remember', { method: 'PUT', cookie });
  assert.equal(saved.status, 200);
  assert.ok(saved.headers.getSetCookie()[0].endsWith('Max-Age=' + 365 * day));
  assert.deepEqual((await call('session', { cookie })).body, { remembered: true });
  assert.equal((await call(resume, { method: 'POST', cookie: old })).status, 401);
  assert.equal((await call('session/remember', { method: 'PUT', cookie: old })).status, 401);
});

test('本机退出与退出其他设备各自断开对应会话，不影响对方', async t => {
  const server = await boot();
  t.after(() => server.cleanup());
  const { login, accounts, connect, call } = server;
  const [current, other, peer] = await Promise.all([accounts[0], accounts[0], accounts[1]].map(login));
  const sockets = [current, other, peer].map(connect);
  await Promise.all(sockets.map(s => s.open()));
  const closing = once(sockets[1].ws, 'close');
  assert.equal((await call('session/others', {method: 'DELETE', cookie: current})).status, 200);
  assert.equal((await closing)[0], 1008);
  assert.equal((await call(resume, {method: 'POST', cookie: other})).status, 401);
  assert.equal((await call('session/others', {method: 'DELETE', cookie: other})).status, 401);
  for (const i of [0, 2]) {
    assert.equal(sockets[i].ws.readyState, 1);
    assert.equal((await call('room', {cookie: i === 0 ? current : peer})).status, 200);
  }
  const another = await login(accounts[0]);
  const done = once(sockets[0].ws, 'close');
  assert.equal((await call('session', {method: 'DELETE', cookie: current})).status, 200);
  assert.equal((await done)[0], 1008);
  assert.equal((await call('room', {cookie: another})).status, 200);
  assert.equal(sockets[2].ws.readyState, 1);
});
