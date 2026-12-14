import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import sharp from 'sharp';
import { loadAssets } from '../../apps/server/main.ts';
import { tokenDigest } from '../../apps/server/store.ts';
import { WISH_LIMIT, type WishChange } from '../../packages/contracts/wishes.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const wishCard = (page: Page, name: string) => page.getByRole('article', { name, exact: true });
const section = (page: Page) => page.getByRole('region', { name: '共同心愿列表' });
const path = '**/api/room/wishes';

async function enter(page: Page, origin: string, account: Account) {
  page.setDefaultTimeout(5500);
  await page.goto(origin);
  await page.getByLabel('账号', { exact:true }).fill(account.login);
  await page.getByLabel('密码', { exact:true }).fill(account.password);
  await button(page, '登录').click();
  await button(page, '打开我们').click();
  await page.getByLabel('共同心愿', { exact:true }).click();
  await section(page).waitFor();
}

test('窄屏和双端完成心愿，选图和失回执后保留原稿并按原编号转成一条回忆', {timeout: 35000}, async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[1]);
  const photo = crypto.randomUUID();
  const raw = await sharp({create:{width:8,height:8,channels:3,background:'#b97963'}}).png().toBuffer();
  assert.equal((await app.call(`room/album/${photo}`, {cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
  const browser = await launch();
  t.after(() => browser.close());
  const a = await browser.newPage({ isMobile:true, hasTouch:true, viewport:{ width:320, height:700 } });
  const b = await browser.newPage({ viewport:{width:900,height:750} });
  await Promise.all([enter(a,app.origin,app.accounts[0]),enter(b,app.origin,app.accounts[1])]);
  const wish = '合成一起去海边';
  await button(a, '记下心愿').click();
  await a.getByLabel('心愿标题').fill(wish);
  await a.getByLabel('备注（选填）').fill('合成愿望备注');
  await a.route(path, route => route.request().method() === 'PUT' ? route.abort('failed') : route.continue());
  await button(a, '保存心愿').click();
  await a.getByText('还没收到保存确认。可以直接重试原提交。', {exact:true}).waitFor();
  assert.equal(await a.getByLabel('心愿标题').inputValue(), wish);
  assert.equal(await a.getByLabel('备注（选填）').inputValue(),'合成愿望备注');
  a.once('dialog', dialog => dialog.dismiss());
  await button(a,'共同回忆').click();
  assert.equal(await a.getByLabel('心愿标题').inputValue(),wish);
  await a.unroute(path);
  await a.route(path, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    assert.equal((await route.fetch()).status(),200);
    await route.abort('failed');
  });
  await button(a,'保存心愿').click();
  await a.getByText('已核对，心愿已保存。',{exact:true}).waitFor();
  await a.unroute(path);
  await wishCard(b,wish).getByRole('button',{name:'标记完成',exact:true}).click();
  await wishCard(a,wish).getByRole('button',{name:'写成共同回忆'}).click();
  assert.equal((await app.store().moments()).length,0);
  assert.equal(await a.getByLabel('标题',{exact:true}).inputValue(),wish);
  assert.equal(await a.getByLabel('回忆（选填）').inputValue(),'');
  assert.equal(await a.getByText('让小灯记住这段回忆').count(),0);
  const thoughts = '合成第一次踩到温暖的海水';
  const oversized = '海'.repeat(1000) + '末';
  await a.context().grantPermissions(['clipboard-read','clipboard-write']);
  await a.evaluate(text=>navigator.clipboard.writeText(text),oversized);
  await a.getByLabel('回忆（选填）').press('Control+v');
  assert.equal(await a.getByLabel('回忆（选填）').inputValue(),oversized);
  assert.equal(await a.getByText(/正文超出上限/).count(),1);
  assert.equal(await button(a,'保存回忆').isDisabled(),true);
  await a.getByLabel('回忆（选填）').fill(thoughts);
  await button(a,'从双人相册选图').click();
  await a.getByRole('button',{name:/选择图片/}).click();
  await button(a,'添加到回忆').click();
  assert.equal(await a.getByLabel('回忆（选填）').inputValue(),thoughts);
  await a.getByRole('img',{name:'相册回忆配图',exact:true}).waitFor();
  const [completed] = await app.store().wishes();
  const remoteChange = (change: WishChange) => app.call('room/wishes',{cookie,method:'PUT',input:change});
  const changed = '合成改过的心愿标题';
  assert.equal((await remoteChange({action:'save',id:completed.id,revision:completed.revision,kind:'go',title:changed,note:'合成新的心愿备注'})).status,200);
  assert.equal((await remoteChange({action:'reopen',id:completed.id,revision:completed.revision+1})).status,200);
  assert.equal((await remoteChange({action:'complete',id:completed.id,revision:completed.revision+2,date:'2025-06-17'})).status,200);
  await button(a,'保存回忆').click();
  await button(a,'核对最新心愿').click();
  const comparison = a.getByRole('group',{name:'核对最新心愿'});
  await comparison.getByText(`标题：${changed}`).waitFor();
  await comparison.getByText('备注：合成新的心愿备注').waitFor();
  await comparison.getByText('完成日：2025-06-17').waitFor();
  assert.equal(await button(a,'保存回忆').isDisabled(),true);
  assert.equal((await app.store().moments()).length,0);
  await button(a,'按最新心愿继续，保留回忆草稿').click();
  assert.equal(await a.getByLabel('标题',{exact:true}).inputValue(),wish);
  assert.equal(await a.getByLabel('回忆（选填）').inputValue(),thoughts);

  const attempts: WishChange[] = [];
  await a.route(path, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    attempts.push(route.request().postDataJSON() as WishChange);
    if (attempts.length !== 1) return route.continue();
    const response = await route.fetch();
    assert.equal(response.status(),200);
    await route.abort('failed');
  });
  await button(a,'保存回忆').click();
  await a.getByText('还没收到保存确认。可以直接重试原提交。',{exact:true}).waitFor();
  await wishCard(b,changed).getByRole('button',{name:'查看共同回忆'}).waitFor();
  assert.equal(await a.getByLabel('回忆（选填）').inputValue(),thoughts);
  await a.getByRole('img',{name:'相册回忆配图',exact:true}).waitFor();
  await button(a,'保存回忆').click();
  await a.getByText('已写成共同回忆。',{exact:true}).waitFor();
  assert.equal(attempts.length,2);
  assert.deepEqual(attempts[1],attempts[0]);
  const [memory] = await app.store().moments();
  assert.equal(memory.body,thoughts);
  assert.equal(memory.shareAI,false);
  assert.deepEqual(memory.albumPhotoIds,[photo]);
  assert.equal((await app.store().moments()).length,1);
  await wishCard(a,changed).getByRole('button',{name:'查看共同回忆'}).click();
  await a.getByRole('heading',{name:wish}).waitFor();
  await a.getByRole('img',{name:'相册回忆配图',exact:true}).waitFor();
  await button(a,'返回共同心愿').click();
  await wishCard(a,changed).getByRole('button',{name:'查看共同回忆'}).waitFor();
  assert.equal(await section(a).evaluate(el=>el.scrollWidth <= el.clientWidth + 1),true);
  await wishCard(b,changed).getByRole('button',{name:'移除心愿'}).click();
  await button(b,'确认移除').click();
  await wishCard(a,changed).waitFor({state:'detached'});
  assert.equal((await app.store().moments())[0].id,memory.id);
});

test('另一端更新时保留心愿草稿，可明确接续；旧接口缺失不阻断普通时光簿', {timeout: 25000}, async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const id = crypto.randomUUID(), title = '合成一起学做饭';
  const save = {action:'save',id,revision:0,kind:'do',title,note:'合成最初备注'} as const;
  assert.equal((await app.call('room/wishes',{cookie:b,method:'PUT',input:save})).status,200);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:390,height:760} });
  await page.addInitScript(() => { Reflect.deleteProperty(String.prototype, 'isWellFormed'); });
  await enter(page,app.origin,app.accounts[1]);
  await wishCard(page,title).getByRole('button',{name:'编辑心愿'}).click();
  const note = page.getByLabel('备注（选填）');
  await note.evaluate(element => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(element, '合成' + String.fromCharCode(0xd800));
    element.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await page.getByText(/有不完整的字符/).waitFor();
  assert.equal(await button(page,'保存心愿').isDisabled(),true);
  await note.fill('合成本页未保存的备注🌱');
  assert.equal((await app.call('room/wishes',{cookie:a,method:'PUT',input:{...save,revision:1,note:'另一设备已修改'}})).status,200);
  await page.getByText(/另一台设备已修改这条心愿/).waitFor();
  assert.equal(await note.inputValue(),'合成本页未保存的备注🌱');
  assert.equal(await button(page,'保存心愿').isDisabled(),true);
  await button(page,'保留草稿，按最新版本继续').click();
  await button(page,'保存心愿').click();
  await wishCard(page,title).getByText('合成本页未保存的备注🌱',{exact:true}).waitFor();
  await wishCard(page,title).getByRole('button',{name:'移除心愿'}).click();
  await button(page,'确认移除').waitFor();
  assert.equal((await app.call('room/wishes',{cookie:a,method:'PUT',input:{...save,revision:3,note:'移除前被修改'}})).status,200);
  await page.getByText('心愿已在另一台设备修改，请重新确认是否移除。',{exact:true}).waitFor();
  assert.equal(await button(page,'确认移除').count(),0);
  await page.route(path, route => route.fulfill({status:404,contentType:'application/json',body:'{}'}));
  await button(page,'共同回忆').click();
  await button(page,'共同心愿').click();
  await page.getByText('此服务版本暂未提供共同心愿。',{exact:true}).waitFor();
  await button(page,'共同回忆').click();
  await button(page,'写下回忆').waitFor();
});

test('新建已提交但回执丢失，核对时有新修改可沿原编号接续', {timeout: 23000}, async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:390,height:760} });
  await enter(page,app.origin,app.accounts[0]);
  await button(page,'记下心愿').click();
  await page.getByLabel('心愿标题').fill('合成回执丢失');
  const note = page.getByLabel('备注（选填）');
  await note.fill('已交给服务端');
  const allowRead = Promise.withResolvers<void>();
  t.after(() => allowRead.resolve());
  const attempts: WishChange[] = [];
  await page.route(path, async route => {
    if (route.request().method() === 'GET') {
      await allowRead.promise;
      return route.continue().catch(() => undefined);
    }
    attempts.push(route.request().postDataJSON() as WishChange);
    if (attempts.length > 1) return route.continue();
    assert.equal((await route.fetch()).status(),200);
    await route.abort('failed');
  });
  await button(page,'保存心愿').click();
  await page.getByText('还没收到保存确认。可以直接重试原提交。',{exact:true}).waitFor();
  await note.fill('回执之后新增的合成内容');
  allowRead.resolve();
  await page.getByText(/上次提交已保存，本页还有后续编辑/).waitFor();
  assert.equal(await note.inputValue(),'回执之后新增的合成内容');
  assert.equal(await button(page,'保存心愿').isDisabled(),true);
  await button(page,'保留草稿，按最新版本继续').click();
  await button(page,'保存心愿').click();
  await wishCard(page,'合成回执丢失').getByText('回执之后新增的合成内容',{exact:true}).waitFor();
  assert.equal(attempts.length,2);
  assert.equal(attempts[1].id, attempts[0].id);
  assert.equal(attempts[1].revision, 1);
  assert.equal((await app.store().wishes()).length,1);
});

test('写满提醒仍可编辑最下面的心愿，取消回到原滚动位置', {timeout: 24000}, async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const author = tokenDigest((await app.store().pair('a',true)).token);
  for (let index = 0; index < WISH_LIMIT; index++) {
    assert.equal(typeof await app.store().changeWish(author,{ action:'save', id:crypto.randomUUID(), revision:0,
      kind:'do', title:'合成心愿 ' + index, note:'' }), 'object');
  }
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:540}});
  await enter(page,app.origin,app.accounts[0]);
  await page.getByText('共同心愿已写满 100 条。',{exact:true}).waitFor();
  assert.equal(await button(page,'记下心愿').isDisabled(),true);
  const target = wishCard(page,'合成心愿 0').getByRole('button',{name:'编辑心愿'});
  await target.scrollIntoViewIfNeeded();
  const before = await target.evaluate(element=>element.getBoundingClientRect().top);
  await target.click();
  assert.equal(await page.getByLabel('心愿标题').inputValue(),'合成心愿 0');
  assert.equal(await page.getByLabel('心愿标题').evaluate(element=>{
    const box=element.getBoundingClientRect();
    return element===document.activeElement && box.top>=0 && box.bottom<=innerHeight;
  }),true);
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('.wish-editor').getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await target.evaluate((element,top)=>element===document.activeElement && Math.abs(element.getBoundingClientRect().top-top)<=2,before),true);
});

test('错误成功回执不能清空草稿或更换心愿编号', { timeout: 20000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 760 } });
  await enter(page, app.origin, app.accounts[0]);
  await button(page, '记下心愿').click();
  const title = page.getByLabel('心愿标题');
  await title.fill('合成保留原稿');
  const attempts: string[] = [];
  await page.route(path, async route => {
    if (route.request().method() !== 'PUT') return route.continue();
    const data = route.request().postDataJSON();
    attempts.push(data.id);
    const wish = { ...data, revision: 1, completedOn: null, memoryId: null };
    const invalid = [{ wish: null }, {}, { wish: { ...wish, id: crypto.randomUUID() } },
      { wish: { ...wish, revision: 2 } }, { wish: { ...wish, title: '错误内容' } }];
    if (attempts.length > invalid.length) return route.continue();
    await route.fulfill({ json: invalid[attempts.length - 1] });
  });
  for (let i = 0; i < 5; i++) {
    const refreshed = page.waitForResponse(r => r.url().endsWith('/api/room/wishes') && r.request().method() === 'GET');
    await button(page, '保存心愿').click();
    await refreshed;
    assert.equal(await title.count(), 1);
    assert.equal(await title.inputValue(), '合成保留原稿');
    await page.getByText('保存结果与提交不符，请核对后重试。', { exact: true }).waitFor();
  }
  await button(page, '保存心愿').click();
  await wishCard(page, '合成保留原稿').waitFor();
  assert.equal(attempts.length, 6);
  assert.equal(new Set(attempts).size, 1);
  assert.equal((await app.store().wishes()).length, 1);
});
