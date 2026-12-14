import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { beijingTime, type Reminder } from '../../packages/contracts/mail.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const protectedRequests = /\/api\/(?:room(?:\/|\?|$)|me\/mail(?:\/.*)?$)/;
const button = (page:Page,name:string) => page.getByRole('button',{name,exact:true});
const phrase = '合成原身份尚未寄出的完整草稿';
const nudge = '纪念日提醒 · 去信箱看看';

async function enter(page:Page,origin:string,account:Account) {
  page.setDefaultTimeout(5500);
  await page.goto(origin);
  await page.getByLabel('账号',{exact:true}).fill(account.login);
  await page.getByLabel('密码',{exact:true}).fill(account.password);
  await button(page,'登录').click();
  await button(page,'打开我们').waitFor();
}

async function openMail(page:Page) {
  await button(page,'打开我们').click();
  await button(page,'双人信箱').click();
  await button(page,'写信').waitFor();
}

async function changeIdentity(context:BrowserContext,origin:string,account:Account) {
  await context.clearCookies();
  const changed=await context.request.post(origin+'/api/session',{ data:account, headers:{Origin:origin} });
  assert.equal(changed.status(),200);
}

async function pauseVerification(page:Page) {
  const requested=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let allowed=false;
  await page.route(protectedRequests,async route=>{
    if (route.request().url().endsWith('/api/room')) requested.resolve();
    await release.promise;
    if (allowed) await route.continue().catch(()=>undefined);
    else await route.abort('failed').catch(()=>undefined);
  });
  return { requested:requested.promise, fail:()=>release.resolve(), allow:()=>{allowed=true;release.resolve();} };
}

async function reopen(page:Page) {
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
}

test('同浏览器换号后恢复旧信箱，身份请求等待期间看不到待投递及个人提醒', {timeout:23000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const a=await app.login(app.accounts[0]);
  assert.equal((await app.call('room/anniversary',{cookie:a,method:'PUT',input:{date:beijingTime(Date.now()).slice(0,10),revision:0}})).status,200);
  const reminder=(await app.call('me/mail/reminder',{cookie:a})).body as Reminder;
  assert.equal((await app.call('me/mail/reminder',{cookie:a,method:'PUT',input:{action:'enable',revision:reminder.revision,
    anniversaryRevision:reminder.anniversary.revision}})).status,200);
  assert.equal((await app.call('me/mail',{cookie:a,method:'PUT',input:{text:'合成定时内容',schedule:beijingTime(Date.now()+3_600_000),requestId:crypto.randomUUID()}})).status,200);
  const browser=await launch();
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:780}});
  const aTab=await context.newPage();
  await enter(aTab,app.origin,app.accounts[0]);
  await button(aTab,nudge).waitFor();
  const reminderCheck=await pauseVerification(aTab);
  t.after(reminderCheck.allow);
  await reopen(aTab);
  await reminderCheck.requested;
  assert.equal(await button(aTab,nudge).isVisible(),false);
  reminderCheck.allow();
  await button(aTab,nudge).waitFor();
  await aTab.unroute(protectedRequests);
  await openMail(aTab);
  await button(aTab,'取消投递').waitFor();
  await button(aTab,'知道了').waitFor();
  const check=await pauseVerification(aTab);
  t.after(check.allow);
  await changeIdentity(context,app.origin,app.accounts[1]);
  await reopen(aTab);
  await check.requested;
  assert.equal(await button(aTab,'取消投递').isVisible(),false);
  assert.equal(await button(aTab,'知道了').isVisible(),false);
  assert.equal(await aTab.getByText(/等待投递/).isVisible(),false);
  check.allow();
  await aTab.getByLabel('账号',{exact:true}).waitFor();
});

test('换号时旧的写信预览和确认按钮先遮挡，核对失败仍不能发送', {timeout:23000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:780}});
  const page=await context.newPage();
  await enter(page,app.origin,app.accounts[0]);
  await openMail(page);
  await button(page,'写信').click();
  await page.getByLabel('信件正文').fill(phrase);
  await button(page,'核对信件').click();
  await page.getByText(phrase,{exact:true}).waitFor();
  const check=await pauseVerification(page);
  t.after(check.allow);
  await changeIdentity(context,app.origin,app.accounts[1]);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await check.requested;
  assert.equal(await page.getByText(phrase,{exact:true}).isVisible(),false);
  assert.equal(await button(page,'确认立即投递').isVisible(),false);
  assert.equal(await page.getByText(phrase,{exact:true}).evaluate(element=>!!element.closest('[inert]')),true);
  check.fail();
  await button(page,'重新核对身份').waitFor();
  assert.equal(await page.getByText(phrase,{exact:true}).isVisible(),false);
  await page.unroute(protectedRequests);
  await button(page,'重新核对身份').click();
  await page.getByLabel('账号',{exact:true}).waitFor();
});

test('同身份离线可继续写，返回前台身份核对失败后重试保留同一草稿', {timeout:25000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:780}});
  const page=await context.newPage();
  await enter(page,app.origin,app.accounts[0]);
  await openMail(page);
  await button(page,'写信').click();
  const field=page.getByLabel('信件正文');
  await field.fill(phrase);
  const original=await field.elementHandle();
  assert.ok(original);
  await context.setOffline(true);
  await field.fill(phrase+'，离线补写');
  assert.equal(await field.inputValue(),phrase+'，离线补写');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  assert.equal(await field.isVisible(),false);
  await reopen(page);
  assert.equal(await field.isVisible(),false);
  await button(page,'重新核对身份').waitFor();
  const retry=await pauseVerification(page);
  t.after(retry.allow);
  await context.setOffline(false);
  await retry.requested;
  assert.equal(await field.isVisible(),false);
  retry.allow();
  await field.waitFor();
  assert.equal(await field.inputValue(),phrase+'，离线补写');
  assert.equal(await original.evaluate(element=>element.isConnected),true);
});

test('遮蔽离线草稿时，关闭、返回和系统后退都能显式确认离开', {timeout:25000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:780}});
  const page=await context.newPage();
  await enter(page,app.origin,app.accounts[0]);
  await openMail(page);
  await button(page,'写信').click();
  const draft=page.getByLabel('信件正文');
  await draft.fill(phrase);
  await context.setOffline(true);
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await reopen(page);
  await button(page,'重新核对身份').waitFor();
  const prompt=page.getByRole('group',{name:'确认离开信箱'});
  const actions=[
    ()=>button(page,'关闭').click(),
    ()=>button(page,'返回').click(),
    ()=>page.evaluate(()=>history.back()),
  ];
  for (const action of actions) {
    await action();
    await prompt.waitFor();
    assert.equal(await draft.isVisible(),false);
    assert.equal(await prompt.getByText(phrase,{exact:true}).count(),0);
    await prompt.getByRole('button',{name:'继续等待核对',exact:true}).click();
    await button(page,'重新核对身份').waitFor();
    assert.equal(await draft.inputValue(),phrase);
    assert.equal(await draft.isVisible(),false);
  }
  await button(page,'关闭').click();
  await prompt.getByRole('button',{name:'放弃草稿并离开',exact:true}).click();
  await button(page,'打开我们').waitFor();
  await draft.waitFor({state:'detached'});
  assert.equal(await prompt.count(),0);
});
