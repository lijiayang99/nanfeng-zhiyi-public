import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { startChat, type Assets } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { MediaStore } from '../../apps/server/media.ts';
import { openStore, type Store } from '../../apps/server/store.ts';
import { launch } from './browser.ts';

type Account = { login: string; password: string };

async function login(context: BrowserContext, origin: string, account: Account) {
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  await page.getByLabel('账号').fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByRole('heading', { level: 1, name: account.login === 'demo-a' ? '小白' : '小橙' }).waitFor();
  await page.getByRole('status').filter({ hasText: /已连接|不在线/ }).waitFor({ timeout: 15_000 });
  return page;
}
async function send(page: Page, text: string) {
  await page.getByLabel('消息', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送' }).click();
}
async function texts(page: Page) {
  return page.locator('ol li p').allTextContents();
}
async function waitForText(page: Page, text: string) {
  await page.getByText(text, { exact: true }).waitFor({ timeout: 20_000 });
}
async function count(page: Page, text: string) {
  return page.locator('li').filter({ hasText: text }).count();
}

test('R1 双会话浏览器验收：实时、断线补齐、去重、权限与会话失效', { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-browser-'));
  const dbPath = join(dir, 'db');
  let store: Store | undefined = await openStore(dbPath);
  const media = new MediaStore(join(dir, 'media'));
  let app: Awaited<ReturnType<typeof startChat>> | undefined;
  let assets: Assets | undefined;
  const browser = await launch();
  let aContext: BrowserContext | undefined;
  try {
    const accounts = await store.seedDemo();
    assets = await loadAssets();
    app = await startChat(store, media, assets);
    const port = Number(new URL(app.origin).port);
    aContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const bContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const [a, b] = await Promise.all([login(aContext, app.origin, accounts[0]), login(bContext, app.origin, accounts[1])]);

    // Realtime in both directions, and duplicate POSTs from a flaky network stay single.
    await b.getByRole('button', {name:'更多', exact:true}).click();
    const before = Date.now();
    await send(a, '第一句 😊');
    await waitForText(b, '第一句 😊');
    assert.ok(Date.now() - before < 5_000, '对方应实时收到消息');
    await b.waitForTimeout(900);
    assert.equal(await a.locator('.read-dot').count(), 0, '面板遮挡不算已读');
    await b.getByRole('button', {name:'关闭', exact:true}).click();
    await a.locator('#msg-1 .read-dot').waitFor({timeout:5000});
    assert.equal(await b.locator('.read-dot').count(), 0, '只有发送者看见绿点');
    await send(b, '收到，这边也好 😄');
    await waitForText(a, '收到，这边也好 😄');
    assert.equal(await count(b, '第一句 😊'), 1);
    assert.deepEqual((await texts(a)).slice(-2), ['第一句 😊', '收到，这边也好 😄']);
    assert.equal(await count(a, '第一句 😊'), 1);

    await b.locator('#msg-2 .read-dot').waitFor({timeout:5000});
    if (process.env.NF_SHOTS) await a.screenshot({path:join(process.env.NF_SHOTS,'read-dot.png')});

    // A drops off the network; the server restarts on the same origin while B keeps chatting.
    await b.getByRole('button', {name:'更多', exact:true}).click();
    await send(a, '断网后才会读到');
    await waitForText(b, '断网后才会读到');
    const cdp = await aContext.newCDPSession(a);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await app.close();
    await a.getByRole('status').filter({ hasText: '正在重连' }).waitFor({ timeout: 10_000 });
    await store.close();
    store = await openStore(dbPath);
    app = await startChat(store, media, assets, { port });
    await b.getByRole('status').filter({ hasText: /已连接|不在线/ }).waitFor({ timeout: 30_000 });
    await b.getByRole('button',{name:'关闭',exact:true}).click();
    await b.locator('#msg-3 .bubble[data-unread-seq]').waitFor({state:'detached',timeout:5000});
    assert.equal(await a.locator('#msg-3 .read-dot').count(), 0);
    await b.locator('#msg-2 .meta').click();
    await b.getByRole('button',{name:'撤回',exact:true}).click();
    await b.getByRole('button',{name:'确认撤回'}).click();
    await b.getByText('你撤回了一条消息').waitFor();
    await send(b, '断线期间第一条');
    await send(b, '断线期间第二条 😊');
    assert.equal(await a.getByRole('status').filter({ hasText: '正在重连' }).count(), 1);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await a.getByRole('status').filter({ hasText: '已连接' }).waitFor({ timeout: 30_000 });
    await waitForText(a, '断线期间第一条');
    await waitForText(a, '断线期间第二条 😊');
    await a.locator('#msg-3 .read-dot').waitFor({timeout:5000});
    await b.locator('#msg-4 .read-dot').waitFor({timeout:5000});
    await b.locator('#msg-5 .read-dot').waitFor({timeout:5000});
    const recovered = await texts(a);
    assert.equal(recovered.filter(text => text === '断线期间第一条').length, 1, '断线期间的消息不能重复');
    assert.ok(recovered.indexOf('断线期间第一条') < recovered.indexOf('断线期间第二条 😊'), '补齐消息保持原顺序');
    assert.equal(recovered.filter(text => text === '第一句 😊').length, 1, '自身消息不重复');

    // Reconnected live path works, and history survives a refresh.
    await send(a, '恢复后的一条');
    await waitForText(b, '恢复后的一条');
    await b.reload();
    await b.getByRole('heading', { level: 1, name: '小橙' }).waitFor();
    await waitForText(b, '恢复后的一条');
    await a.locator('#msg-2.withdrawn').waitFor();
    assert.ok(!(await texts(a)).includes('收到，这边也好 😄'));
    assert.equal(await b.locator('#msg-2.withdrawn').count(),1);
    assert.equal(await b.locator('ol li .bubble > p').count() - await b.locator('ol li .light-label').count(), 5);

    await b.locator('#msg-4 .read-dot').waitFor({timeout:5000});
    await send(a,'今天的云朵像棉花糖。'.repeat(80));
    await b.locator('ol .line').last().getByText(/今天的云朵/).waitFor();
    await b.locator('.timeline').evaluate(el => { el.scrollTop = 0; });
    const jump = b.getByRole('button',{name:'回到最新消息'});
    await jump.waitFor();
    await send(a,'屏幕外的消息');
    await waitForText(b,'屏幕外的消息');
    const lastDot = a.locator('li.mine').filter({hasText:'屏幕外的消息'}).locator('.read-dot');
    await b.waitForTimeout(950);
    assert.equal(await lastDot.count(), 0, '滚动区域之外的消息保持未读');
    await jump.click();
    await lastDot.waitFor({timeout:5000});

    // A third browser without a session can neither see nor write the room.
    const outsider = await browser.newContext();
    const stranger = await outsider.newPage();
    await stranger.goto(`${app.origin}/`);
    await stranger.getByRole('heading', { name: '南风知意' }).waitFor();
    assert.equal(await stranger.getByLabel('消息', { exact: true }).count(), 0);
    const probe = await stranger.evaluate(async () => {
      const read = await fetch('/api/room/messages');
      const write = await fetch('/api/room/messages', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientMessageId: crypto.randomUUID(), body: '陌生人消息' }),
      });
      return [read.status, write.status];
    });
    assert.deepEqual(probe, [401, 401]);
    await outsider.close();

    // Logout revokes the session, and the browser cannot read afterwards.
    await a.getByRole('button', { name: '更多', exact: true }).click();
    await a.getByRole('button', { name: '退出' }).click();
    await a.getByRole('heading', { name: '南风知意' }).waitFor();
    const afterLogout = await a.evaluate(async () => (await fetch('/api/room/messages')).status);
    assert.equal(afterLogout, 401);
    console.log('R1 browser acceptance passed: realtime, reconnect catch-up, dedupe, auth, logout');
  } finally {
    await aContext?.close();
    await browser.close();
    await app?.close();
    await store?.close();
    assert.match(dir.split('/').at(-1)!, /^nan-feng-browser-[A-Za-z0-9]+$/);
    await rm(dir, { recursive: true });
  }
});
