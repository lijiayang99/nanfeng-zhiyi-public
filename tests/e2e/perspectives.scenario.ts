import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import type { Message } from '../../packages/contracts/chat.ts';
import type { Moment } from '../../packages/contracts/moments.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const panel = (page: Page) => page.locator('.perspective-panel');
const field = (page: Page) => panel(page).getByRole('textbox', { name: '我的视角', exact: true });

async function visit(page: Page, origin: string, account: Account, title: string) {
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.getByLabel('账号', { exact: true }).fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await button(page, '登录').click();
  await button(page, '打开我们').click();
  await page.getByLabel('两个人的时光簿', { exact: true }).click();
  await button(page, '共同回忆').click();
  await page.getByRole('heading', { name: title }).click();
  await panel(page).getByText('两个人的视角', { exact: true }).click();
  await field(page).waitFor();
}

test('窄屏双端封存、收回、揭晓和清除，未按封存的草稿只在本页', { timeout: 30000 }, async t => {
  const server = await boot({ assets: await loadAssets() });
  t.after(server.cleanup);
  const cookie = await server.login(server.accounts[0]);
  const title = '合成公园的一天';
  assert.equal((await server.call('room/moments', { cookie, method: 'PUT', input: {
    title, date: '2025-05-10', kind: 'memory', body: '合成公共回忆', shareAI: true,
  } })).status, 200);
  const browser = await launch();
  t.after(() => browser.close());
  const a = await browser.newPage({ viewport: { width: 320, height: 720 } });
  const b = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let writes = 0;
  for (const page of [a, b]) page.on('request', request => {
    if (request.method() === 'PUT' && request.url().endsWith('/perspectives')) writes++;
  });
  await Promise.all([visit(a, server.origin, server.accounts[0], title), visit(b, server.origin, server.accounts[1], title)]);
  const first = '合成甲的封存文字';
  const second = '合成乙的未发草稿';
  await field(a).fill(first);
  await field(b).fill(second);
  assert.equal(writes, 0);
  assert.equal(await panel(a).getByText('知道两人的缩写和共用密码，就能登录任一身份。', { exact: true }).count(), 1);

  await a.route('**/api/room/moments/*/perspectives', route => route.request().method() === 'PUT'
    ? route.abort('failed') : route.fallback());
  await button(a, '封存我的视角').click();
  await panel(a).getByText('暂未收到确认，已保留本页文字。', { exact: true }).waitFor();
  assert.equal(await field(a).inputValue(), first);
  assert.equal(await panel(b).getByText('小橙还未封存', { exact: true }).count(), 1);
  await a.unroute('**/api/room/moments/*/perspectives');
  await button(a, '封存我的视角').click();
  await panel(b).getByText('小橙已封存', { exact: true }).waitFor();
  assert.equal(await panel(b).getByText(first, { exact: true }).count(), 0);
  assert.equal(await field(b).inputValue(), second);

  await button(a, '收回我的视角').click();
  await panel(b).getByText('小橙还未封存', { exact: true }).waitFor();
  assert.equal(await field(a).inputValue(), first);
  await button(a, '封存我的视角').click();
  await panel(b).getByText('小橙已封存', { exact: true }).waitFor();
  await button(b, '封存我的视角').click();
  await panel(a).getByText(second, { exact: true }).waitFor();
  await panel(b).getByText(first, { exact: true }).waitFor();

  // Reopening the section must not paint the last peer text while rechecking.
  await panel(b).getByText('两个人的视角', { exact: true }).click();
  await panel(b).getByText(first, { exact: true }).waitFor({ state: 'hidden' });
  const blocked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  await b.route('**/api/room/moments/*/perspectives', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    blocked.resolve();
    await release.promise;
    await route.continue().catch(() => undefined);
  });
  try {
    await panel(b).getByText('两个人的视角', { exact: true }).click();
    await blocked.promise;
    assert.equal(await panel(b).getByText(first, { exact: true }).count(), 0);
    await button(a, '清除我的视角').click();
    await button(a, '确认清除我的视角').click();
    await panel(a).getByText('我的视角已清除', { exact: true }).waitFor();
  } finally { release.resolve(); }
  await panel(b).getByText('小橙已清除自己的视角', { exact: true }).waitFor();
  assert.equal(await panel(b).getByText(first, { exact: true }).count(), 0);
  assert.equal(await panel(a).getByText(second, { exact: true }).count(), 1);
  assert.equal(await button(a, '封存我的视角').count(), 0);
  assert.equal(await a.locator('.perspective-panel').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
});

test('同浏览器换号后旧页重新展开，核对等待或失败都不显示之前的视角', { timeout: 25000 }, async t => {
  const server = await boot({ assets: await loadAssets() });
  t.after(server.cleanup);
  const cookie = await server.login(server.accounts[0]);
  const title = '合成换号回忆';
  await server.call('room/moments', { cookie, method: 'PUT', input: {
    title, date: '2025-05-10', kind: 'memory', body: '', shareAI: false,
  } });
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const a = await context.newPage();
  await visit(a, server.origin, server.accounts[0], title);
  const localDraft = '合成返回前台的本页草稿';
  await field(a).fill(localDraft);
  const foregroundRead = Promise.withResolvers<void>(), allowForegroundRead = Promise.withResolvers<void>();
  t.after(() => allowForegroundRead.resolve());
  await a.route('**/api/room/moments/*/perspectives', async route => {
    foregroundRead.resolve();
    await allowForegroundRead.promise;
    await route.continue().catch(() => undefined);
  });
  await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await foregroundRead.promise;
  assert.equal(await field(a).count(), 0);
  assert.equal(await panel(a).getByText('小白还未封存', { exact: true }).count(), 0);
  allowForegroundRead.resolve();
  await field(a).waitFor();
  assert.equal(await field(a).inputValue(), localDraft);
  await a.unroute('**/api/room/moments/*/perspectives');
  const prior = '合成旧账号的未揭晓正文';
  await field(a).fill(prior);
  await button(a, '封存我的视角').click();
  await panel(a).getByText(prior, { exact: true }).waitFor();
  await panel(a).getByText('两个人的视角', { exact: true }).click();
  await panel(a).getByText(prior, { exact: true }).waitFor({ state: 'hidden' });
  const requested = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let useServer = false;
  await a.route('**/api/**', async route => {
    if (route.request().url().endsWith('/perspectives')) {
      if (useServer) return route.continue();
      requested.resolve();
      await release.promise;
    }
    await route.abort('failed').catch(() => undefined);
  });
  // Keep the old WebSocket open while the shared Cookie changes in another tab.
  await context.clearCookies();
  const login = await context.request.post(server.origin + '/api/session', { data: server.accounts[1], headers: { Origin: server.origin } });
  assert.equal(login.status(), 200);
  const b = await context.newPage();
  await b.goto(server.origin);
  await b.locator('.timeline').waitFor();
  await a.bringToFront();
  await panel(a).getByText('两个人的视角', { exact: true }).click();
  await requested.promise;
  assert.equal(await panel(a).getByText(prior, { exact: true }).count(), 0);
  assert.equal(await panel(a).getByText('我已封存', { exact: true }).count(), 0);
  release.resolve();
  await panel(a).getByText('暂时无法核实视角，请重新读取。', { exact: true }).waitFor();
  assert.equal(await panel(a).getByText(prior, { exact: true }).count(), 0);
  useServer = true;
  await button(a, '重新读取').click();
  await a.getByLabel('账号', { exact: true }).waitFor();
});

test('超限粘贴保留完整草稿，不能封存被截断的内容', { timeout: 20000 }, async t => {
  const server = await boot({ assets: await loadAssets() });
  t.after(server.cleanup);
  const cookie = await server.login(server.accounts[0]);
  const title = '合成粘贴回忆';
  await server.call('room/moments', { cookie, method: 'PUT', input: {
    title, date: '2025-05-10', kind: 'memory', body: '', shareAI: false,
  } });
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  await visit(page, server.origin, server.accounts[0], title);
  const text = '汉'.repeat(1000) + '末';
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await field(page).press('Control+v');
  assert.equal(await field(page).inputValue(), text);
  assert.equal(await button(page, '封存我的视角').isDisabled(), true);
});

test('同一身份刷新其他回忆的视角时，保留正在输入的控件和选区', { timeout: 22000 }, async t => {
  const server = await boot({ assets: await loadAssets() });
  t.after(server.cleanup);
  const cookie = await server.login(server.accounts[0]);
  const title = '合成输入中的回忆';
  const otherTitle = '合成另一条回忆';
  for (const label of [title, otherTitle]) {
    assert.equal((await server.call('room/moments', { cookie, method: 'PUT', input: {
      title: label, date: '2025-05-10', kind: 'memory', body: '', shareAI: false,
    } })).status, 200);
  }
  const other = ((await server.call('room/moments', { cookie })).body as Moment[]).find(item => item.title === otherTitle)!;
  const browser = await launch();
  t.after(() => browser.close());
  const b = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await visit(b, server.origin, server.accounts[1], title);
  await field(b).fill('甲乙丙丁');
  await field(b).focus();
  const original = (await field(b).elementHandle())!;
  await original.evaluate(element => (element as HTMLTextAreaElement).setSelectionRange(1, 3));
  const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  await b.route('**/api/room/moments/*/perspectives', async route => {
    reading.resolve();
    await release.promise;
    await route.continue().catch(() => undefined);
  });
  assert.equal((await server.call(`room/moments/${other.id}/perspectives`, { cookie, method: 'PUT', input: {
    action: 'seal', revision: 0, text: '甲在另一条回忆封存',
  } })).status, 200);
  await reading.promise;
  const inputState = () => original.evaluate(element => {
    const field = element as HTMLTextAreaElement;
    return [field.isConnected, field === document.activeElement, field.selectionStart, field.selectionEnd, field.value];
  });
  assert.deepEqual(await inputState(), [true, true, 1, 3, '甲乙丙丁']);
  assert.equal(await button(b, '封存我的视角').isDisabled(), true);
  assert.equal(await panel(b).getByText('小橙还未封存', { exact: true }).count(), 0);
  await b.keyboard.insertText('中');
  assert.deepEqual(await inputState(), [true, true, 2, 2, '甲中丁']);
  release.resolve();
  await panel(b).getByText('小橙还未封存', { exact: true }).waitFor();
  assert.deepEqual(await inputState(), [true, true, 2, 2, '甲中丁']);
  assert.equal(await button(b, '封存我的视角').isEnabled(), true);
});

test('原消息、日期和通知跳转保护草稿，远端改类后仍可复制本页草稿', { timeout: 25000 }, async t => {
  const assets = new Map(await loadAssets());
  const worker = assets.get('/push-sw.js')!;
  assets.set('/push-sw.js', { ...worker, body: Buffer.from(worker.body.toString() + `
    self.addEventListener('message', event => {
      if (event.data === 'perspective-test-tap') event.source.postMessage('nf:open-chat');
    });`) });
  const server = await boot({ assets });
  t.after(server.cleanup);
  const cookie = await server.login(server.accounts[1]);
  const sent = await server.call('room/messages', { cookie, method: 'POST', input: {
    clientMessageId: crypto.randomUUID(), body: '合成回忆关联消息', replyPolicy: 'human-only',
  } });
  assert.equal(sent.status, 201);
  const message = sent.body as Message;
  const title = '合成改类回忆';
  const date = new Date(Date.parse(message.createdAt) + 8 * 3600000).toISOString().slice(0, 10);
  const created = await server.call('room/moments', { cookie, method: 'PUT', input: {
    title, date, kind: 'memory', body: '', shareAI: false, sourceSeqs: [message.seq],
  } });
  assert.equal(created.status, 200);
  const [item] = created.body as Moment[];
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await visit(page, server.origin, server.accounts[0], title);
  const draft = '合成本页还没封存，应该能够复制';
  await field(page).fill(draft);
  let confirmations = 0;
  page.on('dialog', async dialog => {
    if (dialog.message() === '放弃还没有封存的视角？') confirmations++;
    await dialog.dismiss();
  });
  await page.getByRole('button', { name: /查看原消息/ }).click();
  assert.equal(confirmations, 1);
  assert.equal(await field(page).inputValue(), draft);
  await button(page, '回看这一天').click();
  await button(page, '那天的聊天').click();
  assert.equal(confirmations, 2);
  assert.equal(await field(page).inputValue(), draft);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/push-sw.js');
    (await navigator.serviceWorker.ready).active!.postMessage('perspective-test-tap');
  });
  await page.getByText('已保留当前操作，完成后可回到聊天。', { exact: true }).waitFor();
  assert.equal(await field(page).inputValue(), draft);
  const putStarted = Promise.withResolvers<void>(), failPut = Promise.withResolvers<void>();
  t.after(() => failPut.resolve());
  await page.route('**/api/room/moments/*/perspectives', async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    putStarted.resolve();
    await failPut.promise;
    await route.abort('failed').catch(() => undefined);
  });
  await button(page, '封存我的视角').click();
  await putStarted.promise;
  await page.getByRole('button', { name: /查看原消息/ }).click();
  assert.equal(confirmations, 2);
  assert.equal(await page.getByRole('heading', { name: title }).count(), 1);
  failPut.resolve();
  await panel(page).getByText('暂未收到确认，已保留本页文字。', { exact: true }).waitFor();
  const conversion = await server.call('room/moments', { cookie, method: 'PUT', input: {
    id: item.id, revision: item.revision, title, date, kind: 'day', body: '', shareAI: false,
  } });
  assert.equal(conversion.status, 200);
  const copy = panel(page).getByRole('textbox', { name: '本页未封存的草稿，可复制后返回' });
  await copy.waitFor();
  assert.equal(await copy.inputValue(), draft);
  assert.equal(await copy.getAttribute('readonly'), '');
  assert.equal(await button(page, '封存我的视角').count(), 0);
});
