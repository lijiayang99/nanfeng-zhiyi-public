import assert from 'node:assert/strict';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const toggle = (page: Page) => page.getByRole('switch', { name: '暂停双方小灯' });
const state = (page: Page, checked: boolean) => page.locator(`[role=switch][aria-checked=${checked}]`).waitFor();
const assets = () => loadAssets();

async function login(page: Page, origin: string, account: Account) {
  page.setDefaultTimeout(6000);
  await page.goto(origin);
  await page.getByLabel('账号', { exact: true }).fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await button(page, '登录').click();
  await page.locator('.timeline').waitFor();
}

async function openDuty(page: Page) {
  await button(page, '更多').click();
  await button(page, '小灯值班').click();
  await toggle(page).waitFor();
}

test('暂停同步双方，聊天草稿保留，暂停状态的顶部灯只打开面板', { timeout: 25000 }, async t => {
  const app = await boot({ assets: await assets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const a = await browser.newPage({ viewport: { width: 360, height: 780 } });
  const b = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await Promise.all([login(a, app.origin, app.accounts[0]), login(b, app.origin, app.accounts[1])]);
  await a.getByText('已连接', { exact: true }).waitFor();
  const draft = a.getByRole('textbox', { name: '消息' });
  await draft.fill('合成聊天草稿');
  await button(a, '开启我的小灯').click();
  await button(a, '关我的灯').waitFor();
  await Promise.all([openDuty(a), openDuty(b)]);
  const update = a.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith('/api/room/duty/pause'));
  await toggle(a).click();
  assert.deepEqual(Object.keys((await update).postDataJSON()).sort(), ['pauseRevision', 'paused']);
  await Promise.all([state(a, true), state(b, true)]);
  assert.equal(await button(b, '手动开启值班').isDisabled(), true);
  await button(a, '关闭').click();
  assert.equal(await draft.inputValue(), '合成聊天草稿');
  await button(a, '打开小灯值班').click();
  await state(a, true);
  const cookie = await app.login(app.accounts[0]);
  const denied = await app.call('me/duty', { cookie, method: 'PUT', input: { mode: 'always' } });
  assert.equal(denied.status, 409);
  await toggle(b).click();
  await Promise.all([state(a, false), state(b, false)]);
  await toggle(a).click();
  await Promise.all([state(a, true), state(b, true)]);
  await b.close();
  await button(a, '关闭').click();
  await a.getByText('对方不在线', { exact: true }).waitFor();
  assert.equal(await a.locator('.duty-bar').count(), 0);
  assert.equal(await draft.inputValue(), '合成聊天草稿');
});

test('未确认、版本冲突和旧接口均不把暂停显示为成功', { timeout: 25000 }, async t => {
  const app = await boot({ assets: await assets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
  await login(page, app.origin, app.accounts[0]);
  await openDuty(page);
  await page.route('**/api/room/duty/pause', route => route.abort(), { times: 1 });
  await toggle(page).click();
  await page.getByText('未收到更改确认，请核对当前状态。', { exact: true }).waitFor();
  await state(page, false);
  await page.route('**/api/room/duty/pause', route => route.fulfill({ status: 409 }), { times: 1 });
  await toggle(page).click();
  await page.getByText('状态可能已由对方更新，请核对后重试。', { exact: true }).waitFor();
  await state(page, false);
  await page.route('**/api/room/duty/pause', route => route.fulfill({ status: 404 }), { times: 1 });
  await toggle(page).click();
  await page.getByText('当前服务暂不支持暂停设置。', { exact: true }).waitFor();
  assert.equal(await toggle(page).isDisabled(), true);
  await state(page, false);
});

test('暂停时发送和撤回重编固定为真人留言，发送延迟到恢复后也不变', { timeout: 25000 }, async t => {
  const app = await boot({ assets: await assets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const a = await browser.newPage();
  const b = await browser.newPage();
  const cookie = await app.login(app.accounts[0]);
  const original = '合成撤回重编原文';
  assert.equal((await app.call('room/messages', { cookie, method: 'POST', input: { clientMessageId: crypto.randomUUID(), body: original } })).status, 201);
  await Promise.all([login(a, app.origin, app.accounts[0]), login(b, app.origin, app.accounts[1])]);
  await Promise.all([openDuty(a), openDuty(b)]);
  await toggle(b).click();
  await Promise.all([state(a, true), state(b, true)]);
  await button(a, '关闭').click();

  const plain = '合成暂停期发出的消息';
  const editing = '合成暂停期重新编辑';
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const payloads: Array<{ body: string; replyPolicy: string }> = [];
  await a.route('**/api/room/messages', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const payload = route.request().postDataJSON();
    payloads.push(payload);
    if (payload.body === plain) { held.resolve(); await release.promise; }
    await route.continue();
  });
  try {
    await a.getByRole('textbox', { name: '消息' }).fill(plain);
    await button(a, '发送').click();
    await held.promise;
    await a.locator('li p').getByText(original, { exact: true }).click();
    await button(a, '撤回').click();
    await button(a, '撤回并重新编辑').click();
    await a.getByRole('textbox', { name: '重新编辑消息' }).fill(editing);
    await button(a, '作为新消息发送').click();
    await b.getByText(editing, { exact: true }).waitFor();
    await toggle(b).click();
    await state(b, false);
  } finally { release.resolve(); }
  await b.getByText(plain, { exact: true }).waitFor();
  for (const p of [a,b]) {
    await p.locator('.timeline .line').filter({hasText:plain}).locator('.meta time').waitFor();
    assert.equal(await p.locator('.timeline .meta').getByText('只留言',{exact:true}).count(),0);
  }
  await a.reload();
  await a.locator('.timeline .line').filter({hasText:editing}).locator('.meta time').waitFor();
  assert.equal(await a.locator('.timeline .meta').getByText('只留言',{exact:true}).count(),0);
  assert.deepEqual(payloads.map(({ body, replyPolicy }) => [body, replyPolicy]), [[plain, 'human-only'], [editing, 'human-only']]);
});
