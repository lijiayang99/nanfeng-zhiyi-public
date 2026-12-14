import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page, Request } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import type { Message, MessagePage } from '../../packages/contracts/chat.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const draft = (page: Page) => page.getByRole('textbox', { name: '消息' });
const pending = (page: Page, body: string) => page.locator('.timeline li.pending').filter({ hasText: body });
const message = (page: Page, body: string) => page.locator('.timeline li[id] p').getByText(body, { exact: true });
const messagePath = '**/api/room/messages';
type Posted = { body: string; clientMessageId: string; textScope?: string; replyToSeq?: number; replyPolicy?: string };

function textPosts(page: Page) {
  const posted: Posted[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/room/messages' && request.method() === 'POST') posted.push(request.postDataJSON());
  });
  return posted;
}

async function login(page: Page, account: Account, remember = true) {
  await page.getByRole('checkbox').setChecked(remember);
  await page.getByLabel('账号', { exact: true }).fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await button(page, '登录').click();
  await draft(page).waitFor();
}

async function send(page: Page, body: string) {
  await draft(page).fill(body);
  await button(page, '发送').click();
}

function isKeyRequest(request: Request) { return new URL(request.url()).pathname === '/api/session/text-outbox'; }
function foreground(page: Page) { return page.evaluate(() => window.dispatchEvent(new Event('online'))); }

test('刷新和联网后可信会话按原 ID 自动补发，未发送草稿无持久化', { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  const first = '合成刷新后补发';
  await send(page, first);
  await pending(page, first).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  assert.equal(posted.length, 1);
  assert.ok(posted[0].textScope);
  const guarded=()=>page.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
  assert.equal(await guarded(),false,'加密落盘后刷新无需确认');
  await draft(page).fill('没按过发送的合成草稿');
  assert.equal(await guarded(),true,'未发送草稿仍保留原退出保护');
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await message(page, first).waitFor();
  assert.equal(await draft(page).inputValue(), '');
  assert.deepEqual(posted, [posted[0], posted[0]]);

  const second = '合成联网后补发';
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await send(page, second);
  await pending(page, second).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  await foreground(page);
  await message(page, second).waitFor();
  assert.deepEqual(posted.slice(2), [posted[2], posted[2]]);
  assert.equal(posted[2].textScope, posted[0].textScope);
  const peer = await app.login(app.accounts[1]);
  const history = (await app.call('room/messages', { cookie: peer })).body as MessagePage;
  assert.deepEqual(history.messages.map(row => row.body).sort(), [first, second].sort());
});

test('旧服务拒绝范围时不降级补发，取消后其他标签刷新也不再重试', { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  const body = '合成取消旧版补发';
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await send(page, body);
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  await page.route(messagePath, route => route.request().method() === 'POST'
    ? route.fulfill({ status: 400, json: { error: 'invalid_message' } }) : route.fallback());
  const refused = page.waitForResponse(response => response.status() === 400 && response.url().endsWith('/api/room/messages'));
  await foreground(page);
  await refused;
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  assert.deepEqual(posted, [posted[0], posted[0]]);
  assert.ok(posted[0].textScope);
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  assert.deepEqual(posted, [posted[0], posted[0]]);
  const other = await context.newPage();
  await other.addInitScript(() => Object.defineProperty(window, 'BroadcastChannel', { value: undefined }));
  const replayed = textPosts(other);
  await other.goto(app.origin);
  const staleRetry = pending(other, body).getByRole('button', { name: '发送失败 · 重试' });
  await staleRetry.waitFor();
  await page.bringToFront();
  await pending(page, body).getByRole('button', { name: '取消', exact: true }).click();
  await pending(page, body).waitFor({ state: 'detached' });
  await other.bringToFront();
  await staleRetry.click();
  await pending(other, body).waitFor({ state: 'detached' });
  await send(other, '合成取消后的正常发送');
  await message(other, '合成取消后的正常发送').waitFor();
  assert.deepEqual(replayed.map(item => item.body), ['合成取消后的正常发送']);
});

test('失效引用恢复后保留原字段，需要主动选择后才去掉引用', { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const peer = await app.login(app.accounts[1]);
  const original = '合成引用原件';
  const written = await app.call('room/messages', {
    cookie: peer, method: 'POST', input: { clientMessageId: crypto.randomUUID(), body: original },
  });
  assert.equal(written.status, 201);
  const seq = (written.body as Message).seq;
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  await message(page, original).click();
  await button(page, '引用回复').click();
  const body = '合成引用回复';
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await send(page, body);
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  const later = '合成回复后的下一条';
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await send(page, later);
  await pending(page, later).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  assert.equal((await app.call('room/messages/' + seq, { cookie: peer, method: 'DELETE' })).status, 200);
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  const explicit = pending(page, body).getByRole('button', { name: '去掉引用发送', exact: true });
  await explicit.waitFor();
  await pending(page, later).getByRole('button', { name: '取消', exact: true }).waitFor();
  assert.equal(await pending(page, later).getByRole('button', { name: '发送失败 · 重试' }).count(), 0);
  assert.equal(posted[0].replyToSeq, seq);
  assert.deepEqual(posted, [posted[0], posted[1], posted[0]]);
  assert.equal(await message(page, body).count(), 0);
  assert.equal(await message(page, later).count(), 0);
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await explicit.click();
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  await page.reload();
  await message(page, body).waitFor();
  await message(page, later).waitFor();
  const { replyToSeq: _, ...plain } = posted[0];
  assert.deepEqual(posted, [posted[0], posted[1], posted[0], plain, plain, posted[1]]);
  const history = (await app.call('room/messages', { cookie: peer })).body as MessagePage;
  assert.equal(history.messages.filter(row => row.clientMessageId === plain.clientMessageId).length, 1);
});

test('新会话无法冒用旧标签的文字范围，存储拒绝和临时会话照常发送', { timeout: 35_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(messagePath, async route => {
    arrived.resolve();
    await release.promise;
    await route.continue().catch(() => undefined);
  }, { times: 1 });
  try {
    await send(page, '合成旧标签在途文字');
    await arrived.promise;
    assert.ok(posted[0].textScope);
    const switched = await context.request.post(`${app.origin}/api/session`, {
      data: app.accounts[0], headers: { Origin: app.origin },
    });
    assert.equal(switched.status(), 200);
  } finally { release.resolve(); }
  await page.getByLabel('账号', { exact: true }).waitFor();

  const blocked = await context.newPage();
  await blocked.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('synthetic permission denial', 'SecurityError'); } });
  });
  const newPosts = textPosts(blocked);
  await blocked.goto(app.origin);
  await send(blocked, '合成存储拒绝时发送');
  await message(blocked, '合成存储拒绝时发送').waitFor();
  assert.equal(newPosts.length, 1);
  assert.ok(newPosts[0].textScope);
  assert.notEqual(newPosts[0].textScope, posted[0].textScope);

  const temporary = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const temporaryPosts = textPosts(temporary);
  let keyRequests = 0;
  temporary.on('request', request => { if (isKeyRequest(request)) keyRequests++; });
  await temporary.goto(app.origin);
  await login(temporary, app.accounts[1], false);
  await send(temporary, '合成临时会话发送');
  await message(temporary, '合成临时会话发送').waitFor();
  assert.equal(temporaryPosts.length, 1);
  assert.equal(temporaryPosts[0].textScope, undefined);
  assert.equal(keyRequests, 0);
  assert.equal(await message(temporary, '合成旧标签在途文字').count(), 0);
});

test('暂查不到范围时保留当前草稿和密文，确认恢复后才补发', { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  const pendingText = '旧版期间保留的合成文字';
  await send(page, pendingText);
  await pending(page, pendingText).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  await draft(page).fill('悬停期间的合成草稿');
  // Use the same authenticated browser context. Finish preparing the legacy
  // response before dispatch, and never detach an in-flight route handler.
  const response = await page.request.get(app.origin + '/api/room');
  assert.equal(response.status(), 200);
  const { textScope, ...withoutScope } = await response.json();
  assert.ok(textScope);
  let legacy = true;
  await page.route('**/api/room', route => legacy ? route.fulfill({
    headers: { 'x-test-scope': 'legacy' }, json: withoutScope,
  }) : route.continue());
  await page.route('**/api/session/text-outbox', route => legacy ? route.fulfill({ status: 404 }) : route.continue());
  const nextRoom = (old: boolean) => page.waitForResponse(r => r.url().endsWith('/api/room') &&
    (r.headers()['x-test-scope'] === 'legacy') === old);
  const missing = nextRoom(true);
  await foreground(page);
  assert.equal((await (await missing).json()).textScope, undefined);
  assert.equal(await draft(page).inputValue(), '悬停期间的合成草稿');
  assert.equal(posted.length, 1);
  legacy = false;
  const restored = nextRoom(false);
  await foreground(page);
  assert.ok((await (await restored).json()).textScope === textScope);
  await message(page, pendingText).waitFor();
  assert.equal(await draft(page).inputValue(), '悬停期间的合成草稿');
  assert.deepEqual(posted, [posted[0], posted[0]]);
});

for(const mode of ['仅密文受限','双存储受限','前项永久拒绝并且双存储受限']) test('取消删除失败会保留真实待发状态，恢复后删除并禁止补发 · '+mode, { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  if (mode.startsWith('前项')) {
    const first='合成首条暂不可补发';
    await page.route(messagePath, r=>r.fulfill({status:400,json:{error:'invalid_message'}}),{times:1});
    await send(page,first);
    await pending(page,first).getByRole('button',{name:'发送失败 · 重试'}).waitFor();
  }
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  const body = '合成取消删除失败';
  await send(page, body);
  const retry = pending(page, body).getByRole('button', { name: '发送失败 · 重试' });
  const cancel = pending(page, body).getByRole('button', { name: '取消', exact: true });
  await retry.waitFor();
  const blocked = await page.evaluateHandle(blockMarker => {
    const original = IDBFactory.prototype.open;
    const write = Storage.prototype.setItem;
    if (blockMarker) Storage.prototype.setItem = ()=>{ throw new DOMException('synthetic failure','SecurityError'); };
    let count = 0;
    IDBFactory.prototype.open = () => { count++; throw new DOMException('synthetic storage failure', 'SecurityError'); };
    return { asked: () => count, restore: () => { IDBFactory.prototype.open = original; Storage.prototype.setItem = write; } };
  }, mode.endsWith('双存储受限'));
  await cancel.click();
  await page.waitForFunction(gate => gate.asked() > 0, blocked);
  assert.equal(await page.evaluate(()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true}))), false);
  await blocked.evaluate(gate => gate.restore());
  await blocked.dispose();
  await retry.waitFor();
  const refreshed = page.waitForResponse(response => isKeyRequest(response.request()));
  await foreground(page);
  await refreshed;
  await pending(page,body).waitFor({state:'detached'});
  await send(page, '合成取消后的新文字');
  await message(page, '合成取消后的新文字').waitFor();
  assert.equal(posted.filter(item => item.body === body).length, 1);
  page.on('dialog', dialog => void dialog.accept());
  await page.reload();
  await draft(page).waitFor();
  await send(page, '合成取消并刷新后的新文字');
  await message(page, '合成取消并刷新后的新文字').waitFor();
  await pending(page, body).waitFor({ state: 'detached' });
  assert.equal(posted.filter(item => item.body === body).length, 1);
});

test('暂时失败的自动重试退避后醒来一次，确认原编号', { timeout: 30_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const posted = textPosts(page);
  await page.goto(app.origin);
  await login(page, app.accounts[0]);
  const body = '合成退避唤醒补发';
  await page.route(messagePath, route => route.abort('connectionreset'), { times: 1 });
  await send(page, body);
  await pending(page, body).getByRole('button', { name: '发送失败 · 重试' }).waitFor();
  await page.route(messagePath, route => route.fulfill({ status: 503 }), { times: 1 });
  const failed = page.waitForResponse(response => response.status() === 503 && response.url().endsWith('/api/room/messages'));
  await foreground(page);
  await failed;
  const failedAt = Date.now();
  await message(page, body).waitFor({ timeout: 14_000 });
  assert.ok(Date.now() - failedAt >= 9_000);
  assert.deepEqual(posted, [posted[0], posted[0], posted[0]]);
});

test('本机密文到期不能冒充送达，手动重试按原编号确认', {timeout:20000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(3500);
  const posted=textPosts(page);
  await page.addInitScript(()=>{ const now=Date.now; Date.now=()=>now()+Number(sessionStorage.getItem('clock')||0); });
  await page.goto(app.origin);
  await login(page,app.accounts[0]);
  const text='合成密文到期后仍在原页';
  await page.route(messagePath,r=>r.abort('connectionreset'),{times:1});
  await send(page,text);
  const retry=pending(page,text).getByRole('button',{name:'发送失败 · 重试'});
  await retry.waitFor();
  await page.evaluate(()=>{sessionStorage.setItem('clock',String(24*3600000+3000));});
  assert.equal(await page.evaluate(()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true}))),false);
  await retry.click();
  await message(page,text).waitFor();
  assert.deepEqual(posted,[posted[0],posted[0]]);
});

test('密钥迟到仍保存暂时失败的文字，已取消的不再回来，未读到暂停状态时只给真人', {timeout:25000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const posted=textPosts(page);
  const held=Promise.withResolvers<void>();
  await page.route('**/api/session/text-outbox',async route=>{
    const response=await route.fetch();
    await held.promise;
    await route.fulfill({response});
  });
  await page.route('**/api/room/duty',r=>r.abort());
  await page.goto(app.origin);
  await login(page,app.accounts[0]);
  const original='合成迟到密钥待发',canceled='合成取消不会回来';
  await page.route(messagePath,r=>r.abort('connectionreset'),{times:2});
  try {
    for(const value of [original,canceled]){
      await send(page,value);
      await pending(page,value).getByRole('button',{name:'发送失败 · 重试'}).waitFor();
    }
    await pending(page,canceled).getByRole('button',{name:'取消',exact:true}).click();
    await pending(page,canceled).waitFor({state:'detached'});
  } finally {held.resolve();}
  await page.waitForFunction(()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
  assert.deepEqual(posted.slice(0,2).map(p=>p.replyPolicy),['human-only','human-only']);
  await page.reload();
  await message(page,original).waitFor();
  assert.equal(posted.length,3);
  assert.deepEqual(posted[2],posted[0]);
  assert.equal(await message(page,canceled).count(),0);
});
