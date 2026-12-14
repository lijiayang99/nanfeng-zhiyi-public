import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page, WebSocketRoute } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { PAGE_SIZE, type Message } from '../../packages/contracts/chat.ts';
import type { Moment } from '../../packages/contracts/moments.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const bubble = (page: Page, text: string) => page.locator('.timeline li[id] p').getByText(text, { exact: true });
const row = (page: Page, text: string) => page.locator('.timeline li[id]').filter({
  has: page.locator('p').getByText(text, { exact: true }),
});
const star = (page: Page, text: string) => row(page, text).locator('.meta svg[fill="currentColor"]');
const presence = (page: Page, text: string) => page.locator('.topbar .presence').getByText(text, { exact: true });

async function login(context: BrowserContext, origin: string, account: Account) {
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin);
  await page.getByLabel('账号', { exact: true }).fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await button(page, '登录').click();
  await page.locator('.timeline').waitFor();
  return page;
}

async function send(page: Page, text: string) {
  await page.getByLabel('消息', { exact: true }).fill(text);
  await button(page, '发送').click();
  await bubble(page, text).waitFor();
}

async function openFromMenu(page: Page, name: string) {
  await button(page, '更多').click();
  await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
}

async function openMemories(page: Page) {
  await button(page, '打开我们').click();
  await button(page, '两个人的时光簿').click();
  await button(page, '共同回忆').click();
}

async function toggleFavorite(page: Page, text: string, favorite: boolean) {
  await bubble(page, text).click();
  await button(page, favorite ? '收藏' : '取消收藏').click();
  await star(page, text).waitFor({ state: favorite ? 'visible' : 'detached' });
}

test('T12 双账号三会话：断网重连补齐收藏、外观、撤回和共同回忆', { timeout: 75_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const [primary, secondary, peer] = await Promise.all([0, 1, 2].map(() =>
    browser.newContext({ viewport: { width: 390, height: 844 } })));

  // Only the second device loses HTTP and its live socket. Both online devices
  // continue to use the same running server and database throughout the test.
  let disconnected = false;
  let secondarySocket: WebSocketRoute | undefined;
  await secondary.routeWebSocket(url => url.host === new URL(app.origin).host && url.pathname === '/ws', async socket => {
    if (disconnected) {
      await socket.close({ code: 1001 });
      return;
    }
    secondarySocket = socket;
    socket.connectToServer();
  });
  const [a1, a2, b] = await Promise.all([
    login(primary, app.origin, app.accounts[0]),
    login(secondary, app.origin, app.accounts[0]),
    login(peer, app.origin, app.accounts[1]),
  ]);
  const pages = [a1, a2, b];
  await Promise.all(pages.map(page => presence(page, '已连接').waitFor()));

  const previous = '合成收藏：旧车票';
  const next = '合成收藏：新车票';
  const recalled = '合成撤回：作废记录';
  const quote = '合成引用：保留记录';
  await send(a1, previous);
  await send(b, next);
  await send(a1, recalled);
  await bubble(b, recalled).click();
  await button(b, '引用回复').click();
  await send(b, quote);
  await Promise.all([previous, next, recalled, quote].map(text => bubble(a2, text).waitFor()));

  await toggleFavorite(a1, previous, true);
  await star(a2, previous).waitFor();
  await toggleFavorite(b, quote, true);
  assert.equal(await star(b, previous).count(), 0);
  assert.equal(await star(a2, quote).count(), 0);

  await openFromMenu(a1, '外观与头像');
  await button(a1, '月光小夜曲').click();
  await button(a1, '关闭').click();
  await a2.locator('.room.night').waitFor();
  await openFromMenu(b, '外观与头像');
  await button(b, '雨后青梅').click();
  await button(b, '关闭').click();

  const original = '合成回忆：初稿';
  const updated = '合成回忆：对方已更新';
  const draft = '合成回忆：旧设备的草稿';
  await bubble(a1, recalled).click();
  await button(a1, '写进回忆').click();
  await a1.getByLabel('标题', { exact: true }).fill(original);
  await button(a1, '保存回忆').click();
  await a1.getByRole('heading', { name: original, exact: true }).waitFor();
  await button(a1, '关闭').click();

  await openMemories(a2);
  await button(a2, '编辑 ' + original).click();
  const title = a2.getByLabel('标题', { exact: true });
  await title.fill(draft);

  disconnected = true;
  await secondary.setOffline(true);
  assert.ok(secondarySocket, '断网前第二台设备应存在实时连接');
  await secondarySocket.close({ code: 1001 });
  await presence(a2, '正在重连').waitFor({ state: 'attached' });
  assert.equal(await a2.evaluate(() => navigator.onLine), false);
  await button(a2, '保存回忆').click();
  await a2.getByText('暂时无法确认更改，请核对最新记录。', { exact: true }).waitFor();
  assert.equal(await title.inputValue(), draft);

  await toggleFavorite(a1, previous, false);
  await toggleFavorite(a1, next, true);
  await openFromMenu(a1, '外观与头像');
  await button(a1, '落日晚霞').click();
  await button(a1, '大号聊天文字 已关闭').click();
  const peerPortraitPicker = a1.locator('.portrait-photo-settings').filter({ hasText: '小白的头像' });
  await peerPortraitPicker.getByRole('button', { name: '小兔子', exact: true }).click();
  await button(a1, '关闭').click();

  await openMemories(b);
  await button(b, '编辑 ' + original).click();
  await b.getByLabel('标题', { exact: true }).fill(updated);
  await button(b, '保存回忆').click();
  await b.getByRole('heading', { name: updated, exact: true }).waitFor();
  await button(b, '关闭').click();

  const withdrawnId = await row(a1, recalled).getAttribute('id');
  assert.ok(withdrawnId);
  await bubble(a1, recalled).click();
  await button(a1, '撤回').click();
  await button(a1, '确认撤回').click();
  await b.locator(`#${withdrawnId}.withdrawn`).waitFor();
  const missedMessage = '合成消息：断网期间发送';
  await send(b, missedMessage);
  await bubble(a1, missedMessage).waitFor();
  assert.equal(await bubble(a2, missedMessage).count(), 0);
  assert.equal(await bubble(a2, recalled).count(), 1);
  assert.equal(await star(a2, previous).count(), 1);
  assert.equal(await a2.locator('.room.night').count(), 1);
  await Promise.all([a1, b].map(page => presence(page, '已连接').waitFor()));

  const refresh = a2.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/room/moments' && response.request().method() === 'GET');
  disconnected = false;
  await secondary.setOffline(false);
  await presence(a2, '已连接').waitFor({ state: 'attached', timeout: 15_000 });
  const refreshed = await refresh;
  assert.equal(refreshed.status(), 200);
  const memories = await refreshed.json() as Moment[];
  assert.deepEqual(memories.map(item => item.title), [updated]);
  await a2.locator('.room.peach.large').waitFor();
  await a2.locator('.topbar .identity .face3').waitFor({ state: 'attached' });
  assert.equal(await title.inputValue(), draft);

  // The connected device changed the shared record while the draft was open.
  // Reconnect keeps that draft visible and the server rejects its stale revision.
  const conflict = a2.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/room/moments' && response.request().method() === 'PUT');
  await button(a2, '保存回忆').click();
  assert.equal((await conflict).status(), 409);
  await a2.getByText('记录或配图已有变化，请核对最新记录。', { exact: true }).waitFor();
  assert.equal(await title.inputValue(), draft);
  a2.once('dialog', dialog => dialog.accept());
  await button(a2, '取消').click();
  await a2.locator('.story-open').filter({ hasText: updated }).click();
  await a2.getByRole('heading', { level: 2, name: updated, exact: true }).waitFor();
  assert.equal(await a2.locator('.story-source').count(), 0);
  await button(a2, '返回时间轴').click();
  assert.equal(await a2.getByRole('heading', { name: draft, exact: true }).count(), 0);
  await button(a2, '关闭').click();

  for (const page of pages) {
    await page.locator(`#${withdrawnId}.withdrawn`).waitFor();
    await row(page, quote).getByText('引用的消息已撤回', { exact: true }).waitFor();
    assert.equal(await page.locator('.timeline').getByText(recalled, { exact: false }).count(), 0);
    assert.equal(await bubble(page, missedMessage).count(), 1);
  }

  for (const page of [a1, a2]) {
    await page.locator('.room.peach.large').waitFor();
    await page.locator('.topbar .identity .face3').waitFor();
    await star(page, next).waitFor();
    assert.equal(await star(page, previous).count(), 0);
    assert.equal(await star(page, quote).count(), 0);
  }
  await b.locator('.room.leaf:not(.large)').waitFor();
  await row(b, quote).locator('.face1').waitFor();
  assert.equal(await star(b, next).count(), 0);

  for (const [page, expected, other] of [[a2, next, quote], [b, quote, next]] as const) {
    await openFromMenu(page, '我的收藏');
    const results = page.locator('.nf-lib-favorites .results button');
    const match = results.getByText(expected, { exact: true });
    await match.waitFor();
    assert.equal(await results.count(), 1);
    assert.equal(await results.getByText(other, { exact: true }).count(), 0);
    await match.click();
    await row(page, expected).and(page.locator('.highlight')).waitFor();
  }
});

test('时光簿回执丢失重试、旧服务拒绝、迟到回执与删除交错', { timeout: 50_000 }, async t => {
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const [a,b]=await Promise.all(app.accounts.map(async account=>
    login(await browser.newContext({viewport:{width:390,height:810}}),app.origin,account)));
  await Promise.all([a,b].map(openMemories));
  const title=a.getByLabel('标题',{exact:true});
  const start=async (name:string)=>{
    await button(a,'写下回忆').click();
    await title.fill(name);
    await button(a,'保存回忆').click();
  };
  const card=(p:Page,name:string)=>p.locator('.story-open').filter({hasText:name});
  const notice=a.locator('.moments-notice');
  const ids:string[]=[];
  const delayed=Promise.withResolvers<void>();
  await a.route('**/api/room/moments/create',async route=>{
    ids.push(route.request().postDataJSON().creationId);
    if (ids.length===1) return route.fulfill({status:404});
    const response=await route.fetch();
    if (ids.length===2) return route.abort('connectionreset');
    if (ids.length===5) await delayed.promise;
    await route.fulfill({response});
  });
  await start('合成重试');
  await notice.filter({hasText:'服务版本'}).waitFor();
  assert.equal((await app.store().moments()).length,0);
  await button(a,'保存回忆').click();
  await notice.filter({hasText:'还没收到保存确认'}).waitFor();
  await card(b,'合成重试').waitFor();
  await title.fill('合成改稿');
  await button(a,'保存回忆').click();
  await notice.filter({hasText:'已有变化'}).waitFor();
  assert.equal(await title.inputValue(),'合成改稿');
  await title.fill('合成重试');
  await button(a,'保存回忆').click();
  await card(a,'合成重试').waitFor();
  assert.equal(new Set(ids).size,1);
  assert.equal((await app.store().moments()).length,1);

  // Hold the delete refresh. The later reconciliation GET fails first.
  const observed=Promise.withResolvers<void>();
  const release=Promise.withResolvers<void>();
  const failed=Promise.withResolvers<void>();
  let deleting=false;
  let reads=0;
  await a.route('**/api/room/moments',async route=>{
    if (!deleting || route.request().method()!=='GET') return route.continue();
    const response=await route.fetch();
    if ((await response.json()).length!==1) return route.fulfill({response});
    if (++reads===1) {
      observed.resolve();
      await release.promise;
      return route.fulfill({response});
    }
    await route.abort('connectionreset');
    failed.resolve();
  });
  const late='合成迟到';
  try {
    await start(late);
    await button(b,'删除 '+late).click();
    deleting=true;
    await button(b,'确认删除').click();
    await card(b,late).waitFor({state:'detached'});
    await observed.promise;
    delayed.resolve();
    await failed.promise;
    await card(a,'合成重试').waitFor();
  } finally {
    delayed.resolve();
    release.resolve();
  }
  await card(a,late).waitFor({state:'detached'});
  assert.equal(ids.length,5);
  assert.notEqual(ids[0],ids[4]);
  assert.deepEqual((await app.store().moments()).map(item=>item.title),['合成重试']);
});

test('同一身份两台设备交错收藏，旧响应不覆盖新状态，另一身份不可见', {timeout:45_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const [first,second,other]=await Promise.all([390,1280,390].map(width=>browser.newContext({viewport:{width,height:810}})));
  const a=app.accounts[0];
  const cookie=await app.login(a);
  const items=['早先收藏','合成车票','书签甲','书签乙'];
  const seqs:number[]=[];
  for (const body of [items[0],...Array.from({length:PAGE_SIZE},(_,i)=>'临时消息'+i),...items.slice(1)]) {
    const sent=await app.call('room/messages',{cookie,method:'POST',input:{body,clientMessageId:crypto.randomUUID()}});
    assert.ok(sent.status<300);
    if (items.includes(body)) seqs.push((sent.body as Message).seq);
  }
  let drop=false;
  await first.routeWebSocket('**/ws',ws=>{
    ws.connectToServer().onMessage(data=>{
      if (drop && JSON.parse(String(data)).type==='favorite') return;
      ws.send(data);
    });
  });
  const [phone,desktop,peer]=await Promise.all([login(first,app.origin,a),login(second,app.origin,a),login(other,app.origin,app.accounts[1])]);
  await Promise.all([phone,desktop,peer].map(page=>presence(page,'已连接').waitFor()));
  // Pause before or after the real request, leaving WebSocket events in flight.
  async function delay(url:string, before=false) {
    const gate=await phone.evaluateHandle(({url,before})=>{
      const original=window.fetch;
      let held=false;
      const pause=Promise.withResolvers<void>();
      const done=Promise.withResolvers<void>();
      window.fetch=async(input,init)=>{
        const path=String(input);
        if (url.endsWith('*') ? !path.startsWith(url.slice(0,-1)) : path!==url) return original(input,init);
        window.fetch=original;
        try {
          if (before) {held=true;await pause.promise}
          const response=await original(input,init);
          if (!before) {held=true;await pause.promise}
          return response;
        } finally {done.resolve()}
      };
      return {ready:()=>held,resume:()=>{pause.resolve();if (!held) window.fetch=original;else return done.promise}};
    },{url,before});
    return {
      held:()=>phone.waitForFunction(gate=>gate.ready(),gate),
      async release(){
        await gate.evaluate(gate=>gate.resume());
        await phone.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
        await gate.dispose();
      },
    };
  }
  await t.test('延迟的收藏确认不覆盖另一设备的取消',async()=>{
    const gate=await delay('/api/me/favorites/'+seqs[1]);
    try {
      await toggleFavorite(phone,items[1],true);
      await gate.held();
      await star(desktop,items[1]).waitFor();
      await toggleFavorite(desktop,items[1],false);
      await star(phone,items[1]).waitFor({state:'detached'});
    } finally {await gate.release()}
    assert.deepEqual((await app.call('me/favorites?seqs='+seqs[1],{cookie})).body,[]);
    assert.equal(await star(phone,items[1]).count(),0);
    assert.equal(await star(peer,items[1]).count(),0);
    assert.equal(await phone.getByText('已保存到我的收藏',{exact:true}).count(),0);
  });
  await t.test('重连补查按消息合并，另一条收藏变动不影响已打开的菜单',async()=>{
    await bubble(phone,items[2]).click();
    await button(phone,'收藏').waitFor();
    drop=true;
    try {await toggleFavorite(desktop,items[2],true)} finally {drop=false}
    const gate=await delay('/api/me/favorites?seqs=*');
    try {
      await phone.evaluate(()=>window.dispatchEvent(new Event('online')));
      await gate.held();
      await toggleFavorite(desktop,items[3],true);
      await star(phone,items[3]).waitFor({state:'attached'});
    } finally {await gate.release()}
    try {
      await star(phone,items[2]).waitFor({state:'attached',timeout:1500});
      await button(phone,'取消收藏').waitFor({timeout:1500});
      assert.equal(await star(phone,items[3]).count(),1);
      assert.equal(await star(peer,items[2]).count(),0);
    } finally {await button(phone,'关闭').click()}
  });
  await t.test('正在读取的历史页也应用同身份的实时收藏',async()=>{
    await button(desktop,'更早消息').click();
    await bubble(desktop,items[0]).waitFor();
    const gate=await delay('/api/room/messages?before_seq=*');
    try {
      await button(phone,'更早消息').click();
      await gate.held();
      await toggleFavorite(desktop,items[0],true);
      await toggleFavorite(desktop,items[3],false);
      await star(phone,items[3]).waitFor({state:'detached'});
    } finally {await gate.release()}
    await bubble(phone,items[0]).waitFor();
    assert.equal(await star(phone,items[0]).count(),1);
  });
  await t.test('两轮补查早于收藏，旧批次晚到且漏收实时通知时仍显示新值',async()=>{
    const write=await delay('/api/me/favorites/'+seqs[3],true);
    drop=true;
    try {
      await bubble(phone,items[3]).click();
      await button(phone,'收藏').click();
      await write.held();
      const sync=phone.waitForResponse('**/api/room/messages?after_seq=*');
      await phone.evaluate(()=>window.dispatchEvent(new Event('online')));
      await sync;
      await phone.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
      const batch=await delay('/api/me/favorites?seqs=*');
      await phone.evaluate(()=>window.dispatchEvent(new Event('online')));
      await batch.held();
      const check=await delay('/api/me/favorites?seqs='+seqs[3]);
      await write.release();
      await check.held();
      await batch.release();
      await check.release();
      await star(desktop,items[3]).waitFor();
      await star(phone,items[3]).waitFor({timeout:1800});
      assert.equal(await star(peer,items[3]).count(),0);
    } finally {drop=false}
  });
  await t.test('冲突补查途中再次修改，保留实时结果',async()=>{
    const save=await delay('/api/me/favorites/'+seqs[2]);
    await toggleFavorite(phone,items[2],false);
    await save.held();
    const check=await delay('/api/me/favorites?seqs='+seqs[2]);
    try {
      await star(desktop,items[2]).waitFor({state:'detached'});
      await toggleFavorite(desktop,items[2],true);
      await star(phone,items[2]).waitFor();
      await save.release();
      await check.held();
      await toggleFavorite(desktop,items[2],false);
      await star(phone,items[2]).waitFor({state:'detached'});
    } finally {await check.release()}
    assert.equal(await star(phone,items[2]).count(),0);
    assert.equal(await star(peer,items[2]).count(),0);
  });
  await t.test('已撤回的消息不再显示迟到的收藏提示',async()=>{
    await phone.getByText('已保存到我的收藏',{exact:true}).waitFor({state:'hidden'});
    const gate=await delay('/api/me/favorites/'+seqs[1]);
    try {
      await toggleFavorite(phone,items[1],true);
      await gate.held();
      await bubble(desktop,items[1]).click();
      await button(desktop,'撤回').click();
      await button(desktop,'确认撤回').click();
      await phone.locator('#msg-'+seqs[1]+'.withdrawn').waitFor();
    } finally {await gate.release()}
    assert.deepEqual((await app.call('me/favorites?seqs='+seqs[1],{cookie})).body,[]);
    assert.equal(await phone.getByText('已保存到我的收藏',{exact:true}).count(),0);
    assert.equal(await phone.locator('#msg-'+seqs[1]+'.withdrawn').count(),1);
  });
  await t.test('已提交但无法复核时不误报成功或失败',async()=>{
    const save=await delay('/api/me/favorites/'+seqs[2]);
    await phone.route('**/api/me/favorites?seqs='+seqs[2],route=>route.abort('connectionreset'),{times:1});
    try {
      await toggleFavorite(phone,items[2],true);
      await save.held();
      await star(desktop,items[2]).waitFor();
      await toggleFavorite(desktop,items[2],false);
      await star(phone,items[2]).waitFor({state:'detached'});
    } finally {await save.release()}
    await phone.getByText('已提交，暂时无法核对最新收藏状态。',{exact:true}).waitFor();
    assert.equal(await star(phone,items[2]).count(),0);
    assert.equal(await star(peer,items[2]).count(),0);
  });
});
