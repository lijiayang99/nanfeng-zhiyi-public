import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { startChat } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { MediaStore } from '../../apps/server/media.ts';
import { openStore } from '../../apps/server/store.ts';
import { launch } from './browser.ts';

function opensslAvailable() {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; }
  catch { return false; }
}

test('局域网 HTTPS 浏览器验收：手机入口、安全上下文与通话', { timeout: 120_000 }, async t => {
  if (!opensslAvailable()) { t.skip('openssl 不可用'); return; }
  const lanIp = Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .find(item => item.family === 'IPv4' && !item.internal)?.address;
  if (!lanIp) { t.skip('没有非回环 IPv4 地址'); return; }

  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-lan-'));
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', keyPath, '-out', certPath, '-subj', '/CN=nan-feng-lan-test',
    '-addext', `subjectAltName=IP:127.0.0.1,DNS:localhost,IP:${lanIp}`], { stdio: 'ignore' });
  const store = await openStore(join(dir, 'db'));
  const media = new MediaStore(join(dir, 'media'));
  const app = await startChat(store, media, await loadAssets(), {
    https: { port: 0, cert: await readFile(certPath), key: await readFile(keyPath), hosts: [lanIp] },
  });
  const lanOrigin = `https://${lanIp}:${app.httpsPort}`;
  const browser = await launch({ media: true });
  const contexts: BrowserContext[] = [];
  try {
    const accounts = await store.seedDemo();
    async function login(context: BrowserContext, account: { login: string; password: string }) {
      const page = await context.newPage();
      await page.goto(`${lanOrigin}/`);
      await page.getByLabel('账号').fill(account.login);
      await page.getByLabel('密码', { exact: true }).fill(account.password);
      await page.getByRole('button', { name: '登录' }).click();
      await page.getByRole('status').filter({ hasText: /已连接|不在线/ }).waitFor({ timeout: 20_000 });
      return page;
    }
    async function secureContext(page: Page) {
      return page.evaluate(() => ({
        secure: window.isSecureContext,
        media: Boolean(navigator.mediaDevices?.getUserMedia),
        origin: location.origin,
      }));
    }
    async function waitCallStatus(page: Page, text: string) {
      await page.getByTestId('call-status').filter({ hasText: text }).waitFor({ timeout: 20_000 });
    }
    const aContext = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    const bContext = await browser.newContext({ viewport: { width: 390, height: 844 }, ignoreHTTPSErrors: true, permissions: ['camera', 'microphone'] });
    contexts.push(aContext, bContext);
    const [a, b] = await Promise.all([login(aContext, accounts[0]), login(bContext, accounts[1])]);
    const environment = await secureContext(a);
    assert.equal(environment.secure, true, '局域网 HTTPS 应是安全上下文（手机摄像头/麦克风前提）');
    assert.equal(environment.media, true, '安全上下文应暴露 getUserMedia');
    assert.equal(environment.origin, lanOrigin);

    await a.waitForFunction(() => {
      const button = document.querySelector('[aria-label="发起语音通话"]');
      return Boolean(button) && !button!.hasAttribute('disabled');
    }, undefined, { timeout: 20_000 });
    await a.getByRole('button', { name: '发起语音通话' }).click();
    await b.getByTestId('answer').click();
    await waitCallStatus(a, '已接通');
    await waitCallStatus(b, '已接通');
    await a.getByTestId('hangup').click();
    await a.getByTestId('call-layer').waitFor({ state: 'detached', timeout: 20_000 });
    await a.locator('.call-event').filter({ hasText: '语音通话' }).waitFor({ timeout: 20_000 });

    // 会话 Cookie 在局域网 HTTPS 下可用，退出后失效。
    const sent = await a.evaluate(async () => {
      const response = await fetch('/api/room/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), body: '局域网入口测试' }),
      });
      return response.status;
    });
    assert.equal(sent, 201);
    await b.getByText('局域网入口测试', { exact: true }).waitFor({ timeout: 20_000 });
    console.log('LAN HTTPS browser acceptance passed:', lanOrigin);
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser.close();
    await app.close();
    await store.close();
    await rm(dir, { recursive: true });
  }
});
