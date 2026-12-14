import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Page, Request } from 'playwright-core';
import sharp from 'sharp';
import { loadAssets } from '../../apps/server/main.ts';
import type { ArchiveEntry } from '../../packages/contracts/archive.ts';
import type { Message } from '../../packages/contracts/chat.ts';
import type { ContextPage } from '../../packages/contracts/context.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

const date = '2025-12-10';
const base = Date.parse(date + 'T00:00:00+08:00');
const stamp = (minutes: number) => base + 60_000 * minutes;
const id = (value: number) => value.toString(16).padStart(64, '0');
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

function archive(number: number, at: number, text: string, options: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return { id: id(number), at, ordinal: 1, text, image: null, speakerId: 'b', showTime: true, ...options };
}

async function search(page: Page) {
  await button(page, '更多').click();
  await button(page, '搜索聊天记录').click();
  return page.locator('.nf-lib-search');
}

test('定位 410 已确认撤回，漏收实时通知也会清掉主聊天原文', {timeout:25_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[1]);
  assert.equal((await app.call('room/messages',{cookie,method:'POST',input:{
    body:'合成的待撤回定位旁边一条',clientMessageId:crypto.randomUUID(),replyPolicy:'human-only',
  }})).status,201);
  const text='合成的待撤回定位消息';
  const sent=await app.call('room/messages',{cookie,method:'POST',input:{
    body:text,clientMessageId:crypto.randomUUID(),replyPolicy:'human-only',
  }});
  assert.equal(sent.status,201);
  const {seq}=sent.body as Message;
  const page=await browser.newPage({viewport:{width:390,height:720}});
  page.setDefaultTimeout(5000);
  const dropped=Promise.withResolvers<void>();
  await page.routeWebSocket('**/ws',socket=>{
    socket.connectToServer().onMessage(data=>{
      const event=JSON.parse(String(data));
      if(event.type==='recall'&&event.seq===seq){dropped.resolve();return;}
      socket.send(data);
    });
  });
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button(page,'登录').click();
  const row=page.locator('#msg-'+seq);
  await row.getByText(text,{exact:true}).waitFor();
  const library=await search(page);
  await library.getByRole('searchbox').fill('合成的待撤回定位');
  const hit=library.getByText(text,{exact:true});
  await hit.waitFor();
  assert.equal((await app.call('room/messages/'+seq,{cookie,method:'DELETE'})).status,200);
  await dropped.promise;
  const result=page.waitForResponse(response=>response.url().includes('/api/room/context?'));
  await hit.click();
  assert.equal((await result).status(),410);
  await page.getByText('这条消息已撤回。',{exact:true}).waitFor();
  await page.locator('.source-return').click();
  await library.getByText('合成的待撤回定位旁边一条',{exact:true}).waitFor();
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.equal(await page.locator('.business-page .page-scroll').evaluate(node=>document.activeElement===node),true);
  await button(page,'关闭').click();
  await row.waitFor();
  assert.equal(await row.getByText(text,{exact:true}).count(),0);
  assert.match(await row.textContent()??'',/撤回了一条消息/);
});

test('无关归档版本变化后返回搜索，重新加载原深度并还原结果位置', {timeout:30_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const unrelated=id(9010);
  const anotherBatch=id(9011);
  await app.store().importArchive(id(9009),Array.from({length:64},(_,i)=>archive(9100+i,stamp(i),'合成深页 '+i)));
  await app.store().importArchive(unrelated,[archive(9200,stamp(70),'合成无关归档')]);
  await app.store().importArchive(anotherBatch,[archive(9300,stamp(-1440),'合成次日之外归档')]);
  const page=await browser.newPage({viewport:{width:390,height:640},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(5000);
  const loaded=page.waitForResponse(response=>response.url().endsWith('/api/room/archive'));
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button(page,'登录').click();
  assert.equal((await loaded).status(),200);
  const library=await search(page);
  const keyword=library.getByRole('searchbox');
  await keyword.fill('合成深页');
  await button(page,'加载更多').click();
  const target=library.locator('.nf-lib-result-main').filter({has:page.getByText('合成深页 8',{exact:true})});
  await target.scrollIntoViewIfNeeded();
  const offset=(element:Element)=>element.getBoundingClientRect().top-element.closest('.page-scroll')!.getBoundingClientRect().top;
  const before=await target.evaluate(offset);
  await target.click();
  const row=page.locator('#archive-'+id(9108));
  await row.waitFor();
  const reread=page.waitForResponse(response=>response.url().includes('/api/room/context?'));
  assert.equal(await app.store().hideArchiveBatch(unrelated),'hidden');
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  assert.equal((await reread).status(),200);
  const delayedArchive=Promise.withResolvers<void>();
  const releaseArchive=Promise.withResolvers<void>();
  const nextRequest=Promise.withResolvers<'aborted'|'next'>();
  t.after(()=>releaseArchive.resolve());
  const watchArchive=(request:Request)=>{
    const url=new URL(request.url());
    if(url.pathname==='/api/room/archive/search'&&url.searchParams.has('before_id'))nextRequest.resolve('next');
  };
  const watchFailure=(request:Request)=>{
    if(new URL(request.url()).pathname==='/api/room/archive/search')nextRequest.resolve('aborted');
  };
  page.on('request',watchArchive);
  page.on('requestfailed',watchFailure);
  await page.route('**/api/room/archive/search?**',async route=>{
    delayedArchive.resolve();
    await releaseArchive.promise;
    await route.continue().catch(()=>undefined);
  },{times:1});
  await page.route('**/api/room/messages?**',async route=>{
    if(new URL(route.request().url()).searchParams.get('filter')!=='search')return route.continue();
    await delayedArchive.promise;
    await route.fulfill({status:500});
  },{times:1});
  const releaseDates=Promise.withResolvers<void>();
  t.after(()=>releaseDates.resolve());
  await page.route('**/api/room/archive/days',async route=>{
    await releaseDates.promise;
    await route.continue().catch(()=>undefined);
  },{times:1});
  await page.locator('.source-return').click();
  const retry=button(page,'加载失败，点击重试');
  await retry.waitFor();
  releaseArchive.resolve();
  assert.equal(await nextRequest.promise,'aborted');
  page.off('request',watchArchive);
  page.off('requestfailed',watchFailure);
  await retry.click();
  assert.equal(await keyword.inputValue(),'合成深页');
  await target.waitFor();
  releaseDates.resolve();
  await page.waitForFunction(text=>document.activeElement?.querySelector('b')?.textContent===text,'合成深页 8');
  assert.ok(Math.abs(await target.evaluate(offset)-before)<=2);

  await target.click();
  await row.waitFor();
  const refresh=page.waitForResponse(response=>response.url().includes('/api/room/context?'));
  assert.equal(await app.store().hideArchiveBatch(anotherBatch),'hidden');
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  assert.equal((await refresh).status(),200);
  const releaseLateDates=Promise.withResolvers<void>();
  t.after(()=>releaseLateDates.resolve());
  await page.route('**/api/room/archive/days',async route=>{
    await releaseLateDates.promise;
    await route.continue().catch(()=>undefined);
  },{times:1});
  await page.locator('.source-return').click();
  await target.waitFor();
  await keyword.focus();
  const scroll=page.locator('.business-page .page-scroll');
  await scroll.evaluate(node=>{node.scrollTop=0;});
  releaseLateDates.resolve();
  await library.getByRole('region',{name:'按日期浏览'}).waitFor();
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  assert.equal(await keyword.evaluate(node=>document.activeElement===node),true);
  assert.ok(await scroll.evaluate(node=>node.scrollTop)<250,'主动聚焦关键词框后，迟到的日期不应滚回第二页');
});

test('手机搜索支持日期快捷筛选、两类消息顺序、全文、大图和原消息定位', { timeout: 60_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[0]);
  const normal = ['合成青山较早消息', '合成青山最新消息'];
  const sequence: number[] = [];
  for (const body of normal) {
    const sent = await app.call('room/messages', { cookie, method: 'POST', input: {
      body, clientMessageId: crypto.randomUUID(), replyPolicy: 'human-only',
    } });
    assert.equal(sent.status, 201);
    sequence.push((sent.body as Message).seq);
  }
  await app.restart({ beforeOpen: async () => {
    const db = new PGlite(app.dbPath);
    try {
      for (const [i, minutes] of [60, 150].entries()) {
        await db.query('UPDATE messages SET created_at=$2 WHERE seq=$1', [sequence[i], new Date(stamp(minutes)).toISOString()]);
      }
    } finally { await db.close(); }
  } });

  const detail = '合成青山长消息\n' + '这是用于验证搜索全文的文字。'.repeat(40) + '\n完整结尾。';
  const image = (await sharp({ create: { width: 96, height: 60, channels: 3, background: '#729345' } }).png().toBuffer()).toString('base64');
  const entries = [archive(1, stamp(130), detail, { showTime: false }),
    archive(2, stamp(129), '', { text: null, image }),
    ...Array.from({ length: 53 }, (_, i) => archive(10 + i, stamp(109 - i), '合成当日记录 ' + i)),
    ...Array.from({ length: 4 }, (_, i) => archive(100 + i, stamp(-1440 * (i + 1)), '合成其他日期 ' + i))];
  const imported = await app.store().importArchive(id(900), entries);
  assert.equal(imported.inserted, entries.length);

  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 730 }, timezoneId: 'America/Los_Angeles' });
  page.setDefaultTimeout(7000);
  await page.goto(app.origin);
  await page.getByLabel('账号', { exact: true }).fill(app.accounts[0].login);
  await page.getByLabel('密码', { exact: true }).fill(app.accounts[0].password);
  await button(page, '登录').click();
  await page.locator('.timeline').waitFor();

  const library = await search(page);
  const chip = button(page, '2025年12月10日');
  await chip.waitFor();
  assert.equal(await library.getByRole('region', { name: '按日期浏览' }).count(), 1);
  const strip = (await library.locator('.nf-lib-date-strip').boundingBox())!;
  const fourth = (await button(page, '2025年12月7日').boundingBox())!;
  assert.ok(fourth.x + fourth.width <= strip.x + strip.width + 1, '四个日期应在窄屏上直接可见');
  await chip.click();
  assert.equal(await chip.getAttribute('aria-pressed'), 'true');
  const dateInput = library.getByLabel('日期', { exact: true });
  assert.equal(await dateInput.inputValue(), date);

  const rows = library.locator('.results .nf-lib-result-main');
  const bodies = () => rows.locator('b').allTextContents();
  const longRow = rows.filter({ hasText: '合成青山长消息' });
  await longRow.waitFor();
  assert.deepEqual((await bodies()).slice(0, 3), [normal[1], detail, '[图片]']);
  assert.equal(await longRow.locator('time').textContent(), date);
  await longRow.click();
  const longMessage = page.locator(`#archive-${id(1)}.highlight`);
  await longMessage.waitFor();
  assert.equal(await longMessage.locator('p').textContent(), detail);
  await page.locator('.source-return').click();
  await longRow.waitFor();

  assert.equal(await rows.getByText(normal[0], { exact: true }).count(), 0);
  await button(page, '加载更多').click();
  await rows.getByText(normal[0], { exact: true }).waitFor();
  const times = await rows.locator('time').allTextContents();
  assert.deepEqual(times.slice(0, 3), ['2025-12-10 02:30', '2025-12-10', '2025-12-10 02:09']);
  const earlier = (await bodies()).indexOf(normal[0]);
  assert.ok(earlier > 3);
  assert.equal((await bodies())[earlier + 1], '合成当日记录 49');
  const scroll = page.locator('.business-page .page-scroll');
  const farResult = rows.getByText('合成当日记录 30', { exact: true });
  await farResult.scrollIntoViewIfNeeded();
  const position = await scroll.evaluate(node => node.scrollTop);
  await farResult.click();
  await page.locator(`#archive-${id(40)}.highlight`).waitFor();
  await page.locator('.source-return').click();
  await farResult.waitFor();
  assert.ok(Math.abs(await scroll.evaluate(node => node.scrollTop) - position) <= 2);

  const keyword = library.getByRole('searchbox');
  await keyword.fill('青山');
  await longRow.waitFor();
  assert.deepEqual(await bodies(), [normal[1], detail, normal[0]]);
  await rows.getByText(normal[1], { exact: true }).click();
  await page.locator(`#msg-${sequence[1]}.highlight`).waitFor();
  await page.locator('.source-return').click();
  await longRow.waitFor();
  assert.equal(await keyword.inputValue(), '青山');
  assert.equal(await dateInput.inputValue(), date);

  await keyword.fill('合成无此词');
  await library.getByText('清除其他筛选后可再查看这一天。', { exact: true }).waitFor();
  await button(page, '只按日期查看').click();
  assert.equal(await keyword.inputValue(), '');
  assert.equal(await dateInput.inputValue(), date);
  await library.getByLabel('发送者').selectOption('b');
  await library.getByLabel('消息类型').selectOption('image');
  await library.getByLabel('开始时间').fill('02:09');
  await library.getByLabel('结束时间').fill('02:09');
  const photo = rows.filter({ hasText: '[图片]' });
  await photo.waitFor();
  assert.equal(await rows.count(), 1);
  await library.getByRole('button', { name: '预览图片', exact: true }).click();
  const viewer = page.getByRole('dialog', { name: '图片大图' });
  await viewer.waitFor();
  const picture = viewer.getByAltText('图片大图');
  assert.match(await picture.getAttribute('src') ?? '', /^blob:/);
  assert.equal(await picture.evaluate(async node => {
    const img = node as HTMLImageElement;
    await img.decode();
    return img.naturalWidth;
  }), 96);
  await viewer.getByRole('button', { name: '放大图片' }).click();
  await viewer.getByRole('button', { name: '还原图片' }).waitFor();
  await button(page, '关闭大图').click();
  await photo.click();
  const targetPhoto = page.locator(`#archive-${id(2)}.highlight`);
  await targetPhoto.waitFor();
  await targetPhoto.getByRole('button', { name: '查看大图', exact: true }).click();
  await viewer.waitFor();
  await button(page, '关闭大图').click();
  await page.locator('.source-return').click();
  await photo.waitFor();

  await app.store().importArchive(id(901), [archive(250, stamp(129), '', { text: null, image, ordinal: 2 })]);
  await button(page, '刷新搜索').click();
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  await t.test('前台确认批次已隐藏，即使聊天图片刷新失败也关闭旧预览，保留筛选', async () => {
    await library.getByRole('button', { name: '预览图片', exact: true }).last().click();
    await viewer.waitFor();
    await app.store().hideArchiveBatch(id(900));
    await page.route(url => url.pathname === '/api/room/archive', route => route.abort(), { times: 1 });
    const failed = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/room/archive');
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await failed;
    await viewer.waitFor({ state: 'hidden', timeout: 2000 });
    await rows.nth(1).waitFor({ state: 'detached' });
    await photo.waitFor();
    assert.equal(await rows.count(), 1);
    assert.equal(await dateInput.inputValue(), date);
    assert.equal(await library.getByLabel('消息类型').inputValue(), 'image');
    assert.equal(await library.getByLabel('开始时间').inputValue(), '02:09');
    assert.equal(await library.getByLabel('发送者').inputValue(), 'b');
    assert.equal(await page.locator('.timeline .archive-entry').count(), 0);
  });
  await t.test('再次联网时搜索框不丢焦点，恢复显示仍有效的图片', async () => {
    await app.store().importArchive(id(902), [archive(251, stamp(129), '', { text: null, image, ordinal: 3 })]);
    await keyword.focus();
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await rows.nth(1).waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(await keyword.evaluate(el => document.activeElement === el), true);
  });
  await button(page, '返回全部日期').click();
  assert.equal(await dateInput.inputValue(), '');

  await t.test('目标查无结果后，同时更新聊天里缓存的对应批次', async () => {
    const lastEntry = page.locator('#archive-' + id(251));
    await lastEntry.waitFor({state:'attached'});
    await rows.nth(1).waitFor();
    // A refresh that started before the hide must not restore the missing row.
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const rechecking = Promise.withResolvers<void>(), unblock = Promise.withResolvers<void>();
    await app.store().importArchive(id(903), [archive(252, stamp(127), '合成另一批')]);
    await page.route(url => url.pathname === '/api/room/archive', async route => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({response});
    }, {times:1});
    try {
      const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/room/archive/search');
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      await Promise.all([held.promise, refreshed]);
      await rows.nth(1).waitFor();
      await page.route('**/api/room/archive/revision', async route => {
        rechecking.resolve();
        await unblock.promise;
        await route.continue();
      }, {times:1});
      await app.store().hideArchiveBatch(id(902));
      await rows.first().click();
      await page.getByText('这条消息已隐藏或不可用。',{exact:true}).waitFor();
      await page.locator('.source-return').click();
      await rows.nth(1).waitFor({state:'detached'});
      await lastEntry.waitFor({state:'detached',timeout:1800});
      assert.equal(await dateInput.inputValue(), '');
      release.resolve();
      await rechecking.promise;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      assert.equal(await lastEntry.count(), 0, '迟到的翻页不能重新显示隐藏图片');
    } finally {
      release.resolve();
      unblock.resolve();
    }
  });

  await button(page, '关闭').click();
  await page.route('**/api/room/archive/**', route => route.fulfill({ status: 404 }));
  await search(page);
  await rows.getByText(normal[1], { exact: true }).waitFor();
  assert.equal(await library.getByRole('region', { name: '按日期浏览' }).count(), 0);
  assert.deepEqual(await bodies(), [normal[1], normal[0]]);
});

test('远处搜索目标一次直达、同分钟精确区别、双向加载并保留草稿和未读', { timeout: 60_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(account => app.login(account)));
  const amount = 2100;
  const far = 30;
  const batch = id(903);
  await app.restart({ beforeOpen: async () => {
    const db = new PGlite(app.dbPath);
    try {
      await db.query(`INSERT INTO messages (seq,speaker_id,client_message_id,origin,body_type,body,reply_policy,created_at)
        SELECT i,'a',gen_random_uuid(),'human','text',CASE WHEN i=$1 THEN '合成定位远端' ELSE '合成普通记录 ' || i END,
          'human-only',$2::timestamptz + i * interval '1 minute' FROM generate_series(1,$3::int) i`,
      [far, new Date(base).toISOString(), amount]);
      await db.query('UPDATE room_sequence SET seq=$1', [amount]);
    } finally { await db.close(); }
  } });
  const first = id(2), second = id(3);
  await app.store().importArchive(batch, [archive(2, stamp(far), '合成同分钟同内容'),
    archive(3, stamp(far), '合成同分钟同内容')]);
  const hiddenBatch = id(904), hidden = id(9);
  await app.store().importArchive(hiddenBatch, [archive(9, stamp(far), '合成稍后隐藏')]);

  assert.equal((await app.call('room/context?seq=30')).status, 401);
  for (const query of ['', 'seq=0', 'seq=30&seq=30', 'seq=30&archive_id=' + first, 'seq=30&direction=bad']) {
    assert.equal((await app.call('room/context?' + query, { cookie: a })).status, 400);
  }
  assert.equal((await app.call('room/context?seq=999999', { cookie: a })).status, 404);
  const around = await app.call('room/context?seq=30', { cookie: a });
  assert.equal(around.status, 200);
  const contextPage = around.body as ContextPage;
  assert.ok(contextPage.older && contextPage.newer);
  assert.equal(contextPage.rows.length, 33);
  const order = contextPage.rows.map(row => row.kind === 'archive' ? row.entry.id : row.message.seq);
  assert.deepEqual(order.slice(12, 17), [29, first, second, hidden, far]);

  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(7000);
  const positional: URL[] = [];
  page.on('request', req => {
    const url = new URL(req.url());
    if (url.pathname === '/api/room/context' || (url.pathname === '/api/room/messages' && url.searchParams.has('before_seq'))) positional.push(url);
  });
  await page.goto(app.origin);
  await page.getByLabel('账号', { exact: true }).fill(app.accounts[0].login);
  await page.getByLabel('密码', { exact: true }).fill(app.accounts[0].password);
  await button(page, '登录').click();
  await page.locator(`#msg-${amount}`).waitFor();
  assert.equal(await page.locator('#msg-30').count(), 0);
  const draft = page.getByLabel('消息', { exact: true });
  await draft.fill('合成聊天草稿');
  const library = await search(page);
  const keyword = library.getByRole('searchbox');
  await keyword.fill('定位远端');
  await library.getByText('合成定位远端', { exact: true }).click();
  const timeline = page.locator('.chat .timeline');
  await timeline.locator('#msg-30.highlight').waitFor();
  assert.deepEqual(positional.map(url => [url.pathname, url.searchParams.get('direction')]), [['/api/room/context', 'around']]);
  assert.equal(await page.locator('.history-window').count(), 0);
  assert.equal(await timeline.locator('#msg-29').count(), 1);
  assert.equal(await timeline.locator(`#archive-${first}`).count(), 1);
  assert.equal(await timeline.locator('#msg-31').count(), 1);
  assert.equal(await timeline.locator(`#msg-${amount}`).count(), 0);

  async function failThenRetry(direction: 'before' | 'after') {
    const control = button(page, direction === 'before' ? '更早消息' : '更晚消息');
    await page.route(url => url.pathname === '/api/room/context' && url.searchParams.get('direction') === direction,
      route => route.abort('failed'), { times: 1 });
    await control.click();
    const retry = button(page, '重试定位');
    await retry.waitFor();
    const visible = await retry.evaluate(el => {
      const view = el.closest('.timeline')!.getBoundingClientRect(), rect = el.getBoundingClientRect();
      return rect.top >= view.top && rect.bottom <= view.bottom &&
        el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    });
    await t.test('请求失败后原处可见且可点重试 ' + direction, () => assert.ok(visible));
    await retry.click();
    await retry.waitFor({ state: 'hidden' });
  }
  await failThenRetry('before');
  await timeline.locator('#msg-1').waitFor();
  assert.equal(await timeline.locator('#msg-30').count(), 1);
  await failThenRetry('after');
  await timeline.locator('#msg-62').waitFor();
  assert.deepEqual(positional.map(url => url.searchParams.get('direction')), ['around', 'before', 'before', 'after', 'after']);
  assert.equal(await draft.inputValue(), '合成聊天草稿');
  await page.locator('.source-return').click();
  assert.equal(await keyword.inputValue(), '定位远端');
  await keyword.fill('同分钟同内容');
  const duplicates = library.locator('.nf-lib-result-main').filter({ hasText: '合成同分钟同内容' });
  await duplicates.first().click();
  await timeline.locator(`#archive-${second}.highlight`).waitFor();
  assert.equal(await timeline.locator(`#archive-${first}.highlight`).count(), 0);
  await page.locator('.source-return').click();
  await duplicates.nth(1).click();
  await timeline.locator(`#archive-${first}.highlight`).waitFor();

  await app.store().hideArchiveBatch(batch);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await timeline.getByText('这条消息已隐藏或不可用。', { exact: true }).waitFor();
  assert.equal(await timeline.locator(`#archive-${first}`).count(), 0);

  const latest = await app.call('room/messages', { cookie: b, method: 'POST', input: {
    body: '合成实时未读', clientMessageId: crypto.randomUUID(), replyPolicy: 'human-only',
  } });
  assert.equal(latest.status, 201);
  const incoming = (latest.body as Message).seq;
  const jump = button(page, '回到最新消息');
  await jump.filter({ hasText: '1 条新消息' }).waitFor();
  assert.equal(await timeline.locator(`#msg-${incoming}`).count(), 0);
  const read = await app.call('room/reads?seqs=' + incoming, { cookie: b });
  assert.deepEqual(read.body, []);
  await jump.click();
  await timeline.locator(`#msg-${incoming}`).waitFor();
  assert.equal(await draft.inputValue(), '合成聊天草稿');
  assert.equal(await timeline.locator('#msg-30').count(), 0);

  await search(page);
  await keyword.fill('稍后隐藏');
  const hiddenResult = library.getByText('合成稍后隐藏', { exact: true });
  await hiddenResult.waitFor();
  await hiddenResult.click();
  await timeline.locator(`#archive-${hidden}.highlight`).waitFor();
  const caller = app.connect(b);
  t.after(() => caller.ws.terminate());
  await caller.open();
  const callId = crypto.randomUUID();
  caller.send({ type: 'call.invite', callId, media: 'audio' });
  await page.getByTestId('answer').waitFor();
  assert.equal(await timeline.locator(`#archive-${hidden}`).count(), 1);
  caller.send({ type: 'call.end', callId });
  await page.getByTestId('answer').waitFor({ state: 'hidden' });
  assert.equal(await draft.inputValue(), '合成聊天草稿');
  await page.locator('.source-return').click();
  await hiddenResult.waitFor();
  await app.store().hideArchiveBatch(hiddenBatch);
  await hiddenResult.click();
  await timeline.getByText('这条消息已隐藏或不可用。', { exact: true }).waitFor();
  assert.equal((await app.call('room/context?archive_id=' + hidden, { cookie: a })).status, 404);
  await page.locator('.source-return').click();
  await keyword.waitFor();
  assert.equal(await keyword.inputValue(), '稍后隐藏');
  await t.test('定位确认已隐藏，回搜索不再显示旧内容', async () => {
    await library.getByText('没有找到相关消息。', {exact:true}).waitFor({timeout:2500});
    assert.equal(await hiddenResult.count(), 0);
  });
  await app.call('room/messages/30', { cookie: a, method: 'DELETE' });
  assert.equal((await app.call('room/context?seq=30', { cookie: a })).status, 410);
});

test('首次版本检查晚于搜索打开时，核对已经显示的图片', {timeout:30_000}, async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const png = await sharp({create:{width:60,height:40,channels:3,background:'#eddcb1'}}).png().toBuffer();
  await app.store().importArchive(id(905),[archive(555,stamp(1),'',{text:null,image:png.toString('base64')})]);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:390,height:844}});
  page.setDefaultTimeout(4000);
  const gate = Promise.withResolvers<void>();
  await page.route('**/api/room/archive/revision',async route => {
    await gate.promise;
    await route.continue();
  },{times:1});
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button(page,'登录').click();
  const library = await search(page);
  const viewer = page.getByRole('dialog',{name:'图片大图'});
  try {
    await button(page,'预览图片').click();
    await viewer.waitFor();
    await app.store().hideArchiveBatch(id(905));
  } finally { gate.resolve(); }
  await viewer.waitFor({state:'hidden',timeout:1800});
  await library.getByText('还没有聊天记录。',{exact:true}).waitFor();
  assert.equal(await library.getByRole('button',{name:'预览图片'}).count(),0);
});
