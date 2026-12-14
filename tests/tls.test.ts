import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { startChat } from '../apps/server/http.ts';
import { MediaStore } from '../apps/server/media.ts';
import { openStore } from '../apps/server/store.ts';
import type { ServerEvent } from '../packages/contracts/signaling.ts';

function opensslAvailable() {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}
function lanAddress(): string | undefined {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .find(item => item.family === 'IPv4' && !item.internal)?.address;
}
function request(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const req = httpsRequest(new URL(url), {
      method: options.method, headers: options.headers, rejectUnauthorized: false,
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(chunk as Buffer));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
async function waitFor<T>(list: T[], predicate: (item: T) => boolean, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = list.find(predicate);
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out; events=${JSON.stringify(list)}`);
}

test('局域网 HTTPS：同网段手机入口可用，会话/WS 与权限仍受校验', { timeout: 30_000 }, async t => {
  if (!opensslAvailable()) { t.skip('openssl 不可用'); return; }
  const lanIp = lanAddress();
  if (!lanIp) { t.skip('没有非回环 IPv4 地址'); return; }
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-tls-'));
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=nan-feng-test',
    '-addext', `subjectAltName=IP:127.0.0.1,DNS:localhost,IP:${lanIp}`], { stdio: 'ignore' });
  const store = await openStore(join(dir, 'db'));
  const media = new MediaStore(join(dir, 'media'));
  const accounts = await store.seedDemo();
  const assets = new Map([['/', { body: Buffer.from('<html>南风知意 局域网</html>'), contentType: 'text/html; charset=utf-8' }]]);
  const app = await startChat(store, media, assets, {
    https: { port: 0, cert: await readFile(certPath), key: await readFile(keyPath), hosts: [lanIp] },
  });
  const lanOrigin = `https://${lanIp}:${app.httpsPort}`;
  try {
    assert.ok(app.httpsOrigin, '应返回 HTTPS 回环入口');
    const page = await request(`${lanOrigin}/`);
    assert.equal(page.status, 200, '局域网 IP 应能打开页面');
    assert.match(page.body.toString('utf8'), /南风知意/);
    const policy = String(page.headers['content-security-policy']);
    assert.ok(policy.includes(`wss://${lanIp}:${app.httpsPort}`), 'CSP 应允许同源 WSS');

    assert.equal((await request(`${app.httpsOrigin}/`, { headers: { host: 'evil.example' } })).status, 403, '未列出的 Host 应拒绝');
    assert.equal((await request(`${lanOrigin}/api/session`, {
      method: 'POST', headers: { Origin: 'http://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify(accounts[0]),
    })).status, 403, '跨源写请求应拒绝');

    const signedIn = await request(`${lanOrigin}/api/session`, {
      method: 'POST', headers: { Origin: lanOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(accounts[0]),
    });
    assert.equal(signedIn.status, 200);
    const setCookie = signedIn.headers['set-cookie'];
    const rawCookie = Array.isArray(setCookie) ? setCookie[0] : String(setCookie ?? '');
    assert.match(rawCookie, /HttpOnly; Secure; SameSite=Strict/, '局域网 Cookie 仍为 Secure');
    const cookie = rawCookie.split(';')[0];
    assert.equal((await request(`${lanOrigin}/api/room`, { headers: { Cookie: cookie } })).status, 200);

    const events: ServerEvent[] = [];
    const ws = new WebSocket(`${lanOrigin.replace('https:', 'wss:')}/ws`, {
      headers: { Origin: lanOrigin, Cookie: cookie }, rejectUnauthorized: false,
    });
    ws.on('message', data => events.push(JSON.parse(data.toString()) as ServerEvent));
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await waitFor(events, event => event.type === 'presence');
    const posted = await request(`${lanOrigin}/api/room/messages`, {
      method: 'POST',
      headers: { Origin: lanOrigin, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientMessageId: randomUUID(), body: '局域网测试' }),
    });
    assert.equal(posted.status, 201);
    const pushed = await waitFor(events, event => event.type === 'message');
    assert.equal(pushed.type === 'message' && pushed.message.body, '局域网测试');
    ws.close();

    const blocked = await new Promise<number>(resolve => {
      const hostile = new WebSocket(`${lanOrigin.replace('https:', 'wss:')}/ws`, {
        headers: { Origin: 'http://evil.example', Cookie: cookie }, rejectUnauthorized: false,
      });
      hostile.on('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode ?? 0); });
      hostile.on('open', () => { hostile.terminate(); resolve(101); });
      hostile.on('error', () => resolve(0));
    });
    assert.equal(blocked, 403, '跨源 WebSocket 应拒绝');

    assert.equal((await fetch(`${app.origin}/`)).status, 200, '回环 HTTP 仍可用');
  } finally {
    await app.close();
    await store.close();
    await rm(dir, { recursive: true });
  }
});
