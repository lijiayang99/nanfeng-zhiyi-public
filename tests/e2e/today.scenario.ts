import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { todayWindow, type TodayChange } from '../../packages/contracts/today.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const path = '**/api/room/today';
const card = (page:Page) => page.getByRole('region',{name:'今天的我们'});
const button = (page:Page,name:string) => card(page).getByRole('button',{name,exact:true});
const marks = (page:Page,text:string) => card(page).locator('.today-sides').getByText(text,{exact:true});

async function visit(page:Page, origin:string, account:Account) {
  page.setDefaultTimeout(5000);
  await page.goto(origin);
  await page.getByLabel('账号',{exact:true}).fill(account.login);
  await page.getByLabel('密码',{exact:true}).fill(account.password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  await page.getByRole('button',{name:'打开我们',exact:true}).click();
}

test('双端主动分享、丢回执核对、迟到回应拒绝以及本人清除，聊天保持原样', {timeout:30000}, async t => {
  const app = await boot({assets:await loadAssets(),now:()=>Date.parse('2026-08-31T14:00:00Z')});
  t.after(app.cleanup);
  const browser = await launch();
  t.after(()=>browser.close());
  const a = await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:650}});
  const b = await browser.newPage({viewport:{width:930,height:750}});
  await Promise.all([visit(a,app.origin,app.accounts[0]),visit(b,app.origin,app.accounts[1])]);
  await button(a,'选择我的状态').click();
  await button(a,'想被抱抱').click();
  assert.equal(await marks(b,'想被抱抱').count(),0);
  assert.equal(await button(b,'回应「我在」').count(),0);
  let writes=0;
  await a.route(path,async route=>{
    if (route.request().method()!=='PUT') return route.continue();
    ++writes;
    assert.equal((await route.fetch()).status(),200);
    return route.abort('failed');
  });
  await button(a,'确认分享').click();
  await marks(a,'想被抱抱').waitFor();
  await card(a).getByText('已核对今天的状态。',{exact:true}).waitFor();
  await marks(b,'想被抱抱').waitFor();
  assert.equal(writes,1);
  assert.equal(await button(b,'清除我的状态').count(),0);
  await a.unroute(path);
  await button(b,'回应「我在」').click();
  await marks(a,'小白回应了「我在」').waitFor();
  await button(b,'撤回「我在」').click();
  await marks(a,'小白回应了「我在」').waitFor({state:'detached'});
  const gotReply = Promise.withResolvers<void>(), releaseReply = Promise.withResolvers<void>();
  t.after(()=>releaseReply.resolve());
  await b.route(path,async route=>{
    if (route.request().method()!=='PUT') return route.continue();
    gotReply.resolve();
    await releaseReply.promise;
    await route.continue();
  });
  await button(b,'回应「我在」').click();
  await gotReply.promise;
  await button(a,'更改我的状态').click();
  await button(a,'想安静一会儿').click();
  await button(a,'确认分享').click();
  await marks(b,'想安静一会儿').waitFor();
  releaseReply.resolve();
  await card(b).getByText('当天状态已经变化，请核对后再操作。',{exact:true}).waitFor();
  assert.equal(await marks(a,'小白回应了「我在」').count(),0);
  await b.unroute(path);
  await button(a,'清除我的状态').click();
  await marks(b,'想安静一会儿').waitFor({state:'detached'});
  assert.equal(await button(b,'回应「我在」').count(),0);
  assert.equal(await card(a).evaluate(element=>element.scrollWidth<=element.clientWidth+1),true);
  assert.equal((await app.store().history(null,null)).messages.length,0);
  assert.deepEqual(await app.store().moments(),[]);
});

test('前台北京时间过日自动隐藏旧状态，核对失败不能继续回应', {timeout:24000}, async t => {
  const end = Date.parse('2026-08-31T16:00:00Z');
  let now=end-3_600_000;
  const app = await boot({assets:await loadAssets(),now:()=>now});
  t.after(app.cleanup);
  const a = await app.login(app.accounts[0]);
  const mine = {action:'status',day:todayWindow(now).day,status:'talk',statusRevision:0} as const satisfies TodayChange;
  assert.equal((await app.call('room/today',{cookie:a,method:'PUT',input:mine})).status,200);
  const browser = await launch();
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:800}});
  await visit(page,app.origin,app.accounts[1]);
  await marks(page,'想聊一会儿').waitFor();
  now=end-1200;
  const read = page.waitForResponse(response=>response.url().endsWith('/api/room/today') && response.request().method()==='GET');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  assert.equal((await read).status(),200);
  await marks(page,'想聊一会儿').waitFor();
  now=end+5;
  await page.route(path, route=>route.abort('failed'));
  await marks(page,'想聊一会儿').waitFor({state:'detached'});
  await card(page).getByText('暂时无法核对当天状态。',{exact:true}).waitFor();
  assert.equal(await button(page,'回应「我在」').count(),0);
  await page.unroute(path);
  await button(page,'重新读取').click();
  await button(page,'选择我的状态').waitFor();
  assert.equal(await marks(page,'想聊一会儿').count(),0);
  assert.equal(await card(page).locator('time').getAttribute('datetime'),'2026-09-01');
});

test('旧服务隐藏卡片，换号后旧标签恢复必须重新核对身份', {timeout:25000}, async t => {
  const app = await boot({assets:await loadAssets(),now:()=>Date.parse('2026-08-31T14:00:00Z')});
  t.after(app.cleanup);
  const browser = await launch();
  t.after(()=>browser.close());
  const legacy = await browser.newPage({viewport:{width:390,height:800}});
  await legacy.route(path,route=>route.fulfill({status:404,contentType:'application/json',body:'{}'}));
  await visit(legacy,app.origin,app.accounts[0]);
  await legacy.getByRole('button',{name:'双人相册',exact:true}).waitFor();
  assert.equal(await card(legacy).count(),0);
  await legacy.close();

  const context = await browser.newContext({viewport:{width:390,height:800}});
  const owner = await context.newPage();
  await visit(owner,app.origin,app.accounts[0]);
  await button(owner,'选择我的状态').click();
  await button(owner,'今天挺好的').click();
  await button(owner,'确认分享').click();
  await marks(owner,'今天挺好的').waitFor();
  await context.clearCookies();
  assert.equal((await context.request.post(app.origin+'/api/session',{
    headers:{Origin:app.origin},data:app.accounts[1],
  })).status(),200);
  const requested = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  await owner.route('**/api/room',route=>route.abort('failed'));
  await owner.route(path,async route=>{
    requested.resolve();
    await release.promise;
    await route.continue().catch(()=>undefined);
  });
  await owner.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await requested.promise;
  assert.equal(await marks(owner,'今天挺好的').count(),0);
  assert.equal(await button(owner,'清除我的状态').count(),0);
  release.resolve();
  await owner.getByLabel('账号',{exact:true}).waitFor();
});

test('当天状态读取损坏不影响我们，错误成功回执不清除原选择', {timeout:20000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage();
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  let first=true, writes=0;
  await page.route(path,async route=>{
    if(route.request().method()==='PUT'&&++writes===1)return route.fulfill({json:{}});
    if(!first)return route.continue();
    first=false;
    const serverNow=Date.now();
    return route.fulfill({json:{...todayWindow(serverNow),serverNow,mine:null}});
  });
  await visit(page,app.origin,app.accounts[0]);
  await button(page,'重新读取').click();
  assert.deepEqual(errors,[]);
  await button(page,'选择我的状态').click();
  await button(page,'想被抱抱').click();
  await button(page,'确认分享').click();
  await card(page).getByText(/还没收到确认/).waitFor();
  assert.equal(await button(page,'想被抱抱').getAttribute('aria-pressed'),'true');
  await button(page,'确认分享').click();
  await marks(page,'想被抱抱').waitFor();
  assert.equal(writes,2);
});
