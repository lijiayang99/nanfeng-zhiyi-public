import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

const tiles = '.nf-lib-images [data-order-id]';
const enabled = '.nf-lib-images[data-album-order-enabled] [data-order-id]';
const button = (page:Page,name:string) => page.getByRole('button',{name,exact:true});
async function open(page:Page, compact:boolean) {
  await page.locator('.timeline').waitFor();
  if (compact) await button(page,'打开我们').click();
  await page.getByRole('button',{name:/^双人相册/}).first().click();
  await page.locator(enabled).first().waitFor();
}
async function check(page:Page, ids:string[]) {
  await page.waitForFunction(({tiles,ids}) => {
    const nodes = document.querySelectorAll<HTMLElement>(tiles);
    return nodes.length === ids.length && ids.every((id,i)=>nodes[i].dataset.orderId === id);
  },{tiles:enabled,ids});
  assert.equal(await page.locator('.image-viewer').count(),0);
}
async function center(page:Page,index:number) {
  const box=await page.locator(tiles).nth(index).boundingBox();
  assert.ok(box);
  return {x: Math.round(box.x+box.width/2),y:Math.round(box.y+box.height/2)};
}

test('双人相册拖动排序、长按与普通滑动、跨页点选、丢失回执、冲突和恢复', {timeout:45_000}, async t => {
  const app = await boot({assets: await loadAssets()});
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[0]);
  const raw = await readFile('apps/web/public/favicon.png');
  const original:string[] = [];
  for(let i=0;i<52;i++){
    const id=crypto.randomUUID();
    assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
    original.unshift(id);
  }
  const browser=await launch();
  t.after(()=>browser.close());
  const [desktop,phone] = await Promise.all(app.accounts.map(async (account,i) => {
    const page=await browser.newPage({viewport:i?{width:320,height:680}:{width:1280,height:840},hasTouch:!!i});
    page.setDefaultTimeout(5500);
    await page.goto(app.origin);
    await page.getByLabel('账号',{exact:true}).fill(account.login);
    await page.getByLabel('密码',{exact:true}).fill(account.password);
    await button(page,'登录').click();
    await open(page,!!i);
    return page;
  }));
  let ids=original.slice(0,50);
  const both=()=>Promise.all([desktop,phone].map(page=>check(page,ids)));
  await both();
  const a=await center(desktop,0), b=await center(desktop,2);
  const drag=async()=>{
    await desktop.mouse.move(a.x,a.y);
    await desktop.mouse.down();
    await desktop.mouse.move(b.x,b.y,{steps:6});
    await desktop.locator('[data-album-drag-target]').waitFor();
  };
  await drag();
  await desktop.keyboard.press('Escape');
  await desktop.mouse.up();
  await both();
  await drag();
  await desktop.mouse.up();
  ids.splice(2,0,ids.shift()!);
  await both();
  const session=await phone.context().newCDPSession(phone);
  const touch=(type:'touchStart'|'touchMove'|'touchEnd'|'touchCancel',p?:{x:number;y:number})=>
    session.send('Input.dispatchTouchEvent',{type,touchPoints:p ? [p] : []});
  // A stationary long press near the edge must never scroll or save.
  const edge=await phone.locator(tiles).nth(15).evaluate(node=>{
    const scroller=node.closest('.page-scroll')!;
    const bounds=scroller.getBoundingClientRect();
    const dest=bounds.bottom-18;
    scroller.scrollTop+=node.getBoundingClientRect().top+12-dest;
    return {x:node.getBoundingClientRect().left+22,y:dest,top:scroller.scrollTop};
  });
  let puts=0;
  phone.on('request',r=>{if(r.url().endsWith('/room/album/order')) puts++;});
  await phone.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  await touch('touchStart',{x:edge.x,y:edge.y});
  await phone.locator('.nf-album-drag-preview').waitFor();
  await phone.waitForTimeout(240);
  await touch('touchEnd');
  assert.equal(await phone.locator('.page-scroll').evaluate(el=>el.scrollTop),edge.top);
  assert.equal(puts,0);
  await phone.locator('.page-scroll').evaluate(el=>{el.scrollTop=0;});
  await phone.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  const start=await center(phone,2),dest=await center(phone,0);
  await touch('touchStart',start);
  await phone.locator('.nf-album-drag-preview').waitFor();
  await touch('touchMove',dest);
  await touch('touchCancel');
  await both();
  await touch('touchStart',start);
  await phone.locator('.nf-album-drag-preview').waitFor();
  await touch('touchMove',dest);
  await touch('touchEnd');
  ids=original.slice(0,50);
  await both();
  assert.equal(await phone.evaluate(()=>document.documentElement.scrollWidth),320);
  await phone.locator(tiles).first().tap();
  await button(phone,'关闭大图').click();
  await check(phone,ids);
  const point=await center(phone,6);
  await touch('touchStart',point);
  await touch('touchMove',{...point,y:point.y-70});
  await touch('touchMove',{...point,y:point.y-155});
  await touch('touchEnd');
  await phone.waitForFunction(()=>document.querySelector('.page-scroll')!.scrollTop>20);
  await both();

  await button(desktop,'排序').click();
  await desktop.locator(tiles).first().press('Enter');
  await button(desktop,'加载更多').click();
  await desktop.locator(tiles).nth(51).press('Enter');
  ids=[...original.slice(1),original[0]];
  await check(desktop,ids);
  await check(phone,ids.slice(0,50));
  await button(phone,'加载更多').click();
  await check(phone,ids);
  await desktop.reload();
  await open(desktop,false);
  await check(desktop,ids.slice(0,50));
  await button(desktop,'加载更多').click();
  await check(desktop,ids);
  await button(desktop,'排序').click();
  const path='**/api/room/album/order';
  await desktop.route(path,async route=>{
    await route.fulfill({status:409,body:'{}'});
  },{times:1});
  await desktop.locator(tiles).first().click();
  await desktop.locator(tiles).nth(1).click();
  await desktop.getByText(/相册有变化/).waitFor();
  await check(desktop,ids);
  await desktop.route(path,route=>route.fulfill({json:{}}),{times:1});
  await desktop.locator(tiles).first().click();
  await desktop.locator(tiles).nth(1).click();
  await desktop.getByText(/保存结果未确认/).waitFor();
  await check(desktop,ids);
  await desktop.route(path,async route=>{
    assert.equal((await route.fetch()).status(),200);
    await route.abort();
  },{times:1});
  await desktop.locator(tiles).first().click();
  await desktop.locator(tiles).nth(1).click();
  [ids[0],ids[1]]=[ids[1],ids[0]];
  await both();
  await button(desktop,'恢复时间顺序').click();
  await button(desktop,'取消').click();
  await check(desktop,ids);
  await button(desktop,'恢复时间顺序').click();
  await button(desktop,'确认恢复').click();
  ids=original;
  await both();
  await button(desktop,'完成排序').click();
  // Simulate a rollback between pages, then an upgrade under a legacy cursor.
  const legacy = '**/api/room/album?*';
  await desktop.reload();
  await open(desktop,false);
  await desktop.route(legacy, async route=>{
    const url=new URL(route.request().url());
    url.searchParams.delete('order');
    url.searchParams.delete('order_version');
    await route.fulfill({response:await route.fetch({url:url.href})});
  });
  await button(desktop,'加载更多').click();
  const imgs=desktop.locator('.nf-lib-month img');
  await imgs.nth(51).waitFor();
  assert.deepEqual(await imgs.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('src')!.split('/').pop())),original);
  assert.equal(await desktop.locator(tiles).count(),0);
  await desktop.reload();
  await desktop.locator('.timeline').waitFor();
  await desktop.getByRole('button',{name:/^双人相册/}).first().click();
  await button(desktop,'加载更多').waitFor();
  await desktop.unroute(legacy);
  await button(desktop,'加载更多').click();
  await check(desktop,original);
  await desktop.getByLabel('上传者').selectOption('a');
  await desktop.locator('.nf-lib-month').first().waitFor();
  assert.equal(await desktop.locator(tiles).count(),0);
  await phone.route(legacy,route=>route.fulfill({status:503}),{times:1});
  assert.equal((await app.call('room/album/'+original[0],{cookie,method:'DELETE'})).status,200);
  await button(phone,'加载失败，点击重试').waitFor();
  assert.equal(await phone.locator('.nf-lib-month img').count(),0);
  await button(phone,'加载失败，点击重试').click();
  await check(phone,original.slice(1));
});

test('恢复排序须单独确认，同位置连点、取消重开及另一端改序均不自动重置', {timeout:25_000}, async t => {
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]);
  const raw=await readFile('apps/web/public/favicon.png');
  const ids=[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
  for(const id of ids) assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
  async function move(id:string,targetId:string) {
    const {orderVersion}=(await app.call('room/album?order=shared',{cookie})).body as {orderVersion:string};
    const saved=await app.call('room/album/order',{cookie,method:'PUT',input:{orderVersion,id,targetId}});
    assert.equal(saved.status,200);
    return (saved.body as {orderVersion:string}).orderVersion;
  }
  await move(ids[0],ids[2]);
  const browser=await launch();
  t.after(()=>browser.close());
  const phone=await browser.newPage({viewport:{width:320,height:680},hasTouch:true});
  phone.setDefaultTimeout(4500);
  await phone.goto(app.origin);
  await phone.getByLabel('账号',{exact:true}).fill(app.accounts[1].login);
  await phone.getByLabel('密码',{exact:true}).fill(app.accounts[1].password);
  await button(phone,'登录').click();
  await open(phone,true);
  await button(phone,'排序').tap();
  const start=button(phone,'恢复时间顺序'),confirm=button(phone,'确认恢复');
  const ready=()=>phone.waitForFunction(()=>[...document.querySelectorAll<HTMLButtonElement>('.nf-lib-album-actions button')]
    .some(b=>b.textContent==='确认恢复'&&!b.disabled));
  const writes:unknown[]=[];
  phone.on('request',req=>{if(req.url().endsWith('/room/album/order')) writes.push(req.postDataJSON());});
  for (const width of [320,390]) {
    await phone.setViewportSize({width,height:680});
    const rect=await start.boundingBox();
    assert.ok(rect);
    const x=Math.round(rect.x+rect.width*.8), y=Math.round(rect.y+rect.height/2);
    await phone.touchscreen.tap(x,y);
    await confirm.waitFor();
    assert.equal(await phone.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('button')?.textContent,{x,y}),'确认恢复');
    await phone.touchscreen.tap(x,y);
    await phone.waitForTimeout(100);
    assert.equal(writes.length,0,'同位置第二次触碰不能清除两个人的排列');
    await ready();
    await button(phone,'取消').tap();
    await start.tap();
    assert.equal(await confirm.isDisabled(),true);
    await button(phone,'取消').tap();
  }
  await start.tap();
  await ready();
  const orderVersion=await move(ids[2],ids[1]);
  await confirm.waitFor({state:'detached'});
  await check(phone,[ids[0],ids[1],ids[2]]);
  assert.deepEqual(writes,[]);
  await start.tap();
  assert.equal(await confirm.isDisabled(),true);
  await confirm.tap();
  await check(phone,[ids[2],ids[1],ids[0]]);
  assert.deepEqual(writes,[{orderVersion,reset:true}]);
});

test('已查看第二页时另一端连续上传，前一轮刷新被中止后仍读回完整两页', {timeout:25_000}, async t => {
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]);
  const raw=await readFile('apps/web/public/favicon.png');
  const ids:string[]=[];
  async function upload() {
    const id=crypto.randomUUID();
    assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
    ids.unshift(id);
  }
  for(let i=0;i<52;i++) await upload();
  const browser=await launch();
  t.after(()=>browser.close());
  const phone=await browser.newPage({viewport:{width:320,height:680},hasTouch:true});
  phone.setDefaultTimeout(5000);
  await phone.goto(app.origin);
  await phone.getByLabel('账号',{exact:true}).fill(app.accounts[1].login);
  await phone.getByLabel('密码',{exact:true}).fill(app.accounts[1].password);
  await button(phone,'登录').click();
  await open(phone,true);
  await button(phone,'加载更多').tap();
  await check(phone,ids);
  const first=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const path='**/api/room/album?*';
  await phone.route(path,async route=>{
    first.resolve();
    await release.promise;
    await route.abort().catch(()=>{}); // The second event superseded this request.
  },{times:1});
  try {
    await upload();
    await first.promise;
    assert.equal(await phone.locator('.nf-lib-month img').count(),0);
    const second=phone.waitForResponse(path);
    await upload();
    assert.equal((await second).status(),200);
    await phone.locator(enabled).first().waitFor();
    assert.equal(await phone.locator(tiles).count(),ids.length);
    await check(phone,ids);
  } finally { release.resolve(); }
  await check(phone,ids);
  assert.equal(await button(phone,'加载更多').count(),0);
});
