import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { Page, Route } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

type Adapter = (source:{audio:Buffer;mime:string},signal:AbortSignal)=>Promise<string>;
const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const words=(page:Page)=>page.getByRole('group',{name:'语音转文字'});
const path=(seq:number)=>'/api/room/messages/'+seq+'/transcription';

async function fixture(t:TestContext, transcribe?:Adapter) {
  const settings={assets:await loadAssets(),transcribe};
  const app=await boot(settings);
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[1]);
  const audio=execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','anullsrc=r=48000:cl=mono',
    '-t','0.45','-c:a','libopus','-f','webm','pipe:1'],{timeout:8000});
  for(let seq=1;seq<=2;seq++){
    const file=await app.call('room/attachments?kind=audio',{method:'POST',raw:audio,contentType:'audio/webm',cookie});
    assert.equal(file.status,201);
    const {attachment}=file.body as {attachment:{id:string}};
    const response=await app.call('room/messages',{method:'POST',
      input:{attachmentId:attachment.id,clientMessageId:randomUUID(),replyPolicy:'human-only'},cookie});
    assert.equal(response.status,201);
  }
  const text=await app.call('room/messages',{method:'POST',
    input:{body:'这是合成文字消息',clientMessageId:randomUUID(),replyPolicy:'human-only'},cookie});
  assert.equal(text.status,201);
  const page=await browser.newPage({viewport:{width:320,height:590},isMobile:true,hasTouch:true});
  page.setDefaultTimeout(6500);
  const pageErrors:string[]=[];
  page.on('pageerror',error=>pageErrors.push(error.message));
  const requests:string[]=[];
  page.on('request',req=>{if(req.url().endsWith('/transcription'))requests.push(req.url());});
  async function open(seq:number) {
    await page.locator('#msg-'+seq+' .meta').click();
    await button(page,'引用回复').waitFor();
  }
  async function signIn() {
    await page.goto(app.origin);
    await page.getByRole('textbox',{name:'账号',exact:true}).fill(app.accounts[0].login);
    await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
    await page.getByRole('checkbox',{name:'记住这台设备，下次直接进入'}).uncheck();
    await button(page,'登录').click();
    await page.locator('#msg-1').waitFor();
  }
  async function logoutState() {
    await button(page,'登录').waitFor();
    assert.equal(await words(page).count(),0);
  }
  return {app,page,cookie,audio,requests,pageErrors,open,signIn,logoutState};
}

test('转写未启用时语音原有播放和消息菜单可用', {timeout:25_000}, async t=>{
  const {page,open,signIn,requests}=await fixture(t);
  await signIn();
  await page.locator('#msg-1').getByRole('button',{name:'播放语音'}).waitFor();
  await open(1);
  assert.equal(await words(page).count(),0);
  assert.equal(requests.length,0);
});

test('须本人转写，手机竖横屏可用，关闭、后台和撤回清掉对应结果', {timeout:40_000}, async t=>{
  const hidden=Promise.withResolvers<string>(), recalled=Promise.withResolvers<string>();
  const second=Promise.withResolvers<void>(), third=Promise.withResolvers<void>();
  t.after(()=>{hidden.resolve('后台迟到文字');recalled.resolve('撤回迟到文字');});
  const sourceBytes:Buffer[]=[];
  const excerpt='院子里的桂花开了。';
  const context=await fixture(t,async(source)=>{
    assert.equal(source.mime,'audio/webm');
    assert.deepEqual(Object.keys(source).sort(),['audio','mime']);
    sourceBytes.push(Buffer.from(source.audio));
    if(sourceBytes.length===1)return excerpt;
    if(sourceBytes.length===2){second.resolve();return hidden.promise;}
    third.resolve();return recalled.promise;
  });
  const {app,page,cookie,audio,requests,pageErrors,open,signIn}=context;
  await signIn();
  const room=await page.request.get(app.origin+'/api/room');
  const {transcriptionScope}=await room.json() as {transcriptionScope:string};
  assert.ok(transcriptionScope);
  await open(3);
  assert.equal(await words(page).count(),0);
  await button(page,'关闭').click();
  await open(1);
  await page.getByText('点按后，仅将这条语音交给家中电脑识别。',{exact:true}).waitFor();
  assert.equal(requests.length,0);
  const started=page.waitForRequest(req=>req.url().endsWith(path(1)));
  await button(page,'转文字').click({trial:true});
  await button(page,'转文字').evaluate(element=>{
    (element as HTMLButtonElement).click();
    (element as HTMLButtonElement).click();
  });
  const request=await started;
  assert.equal(request.method(),'POST');
  assert.equal(request.postData(),null);
  assert.equal(await request.headerValue('x-nf-member'),'a');
  assert.equal(await request.headerValue('x-nf-transcription-scope'),transcriptionScope);
  const result=words(page).getByText(excerpt,{exact:true});
  await result.waitFor();
  assert.equal(requests.length,1);
  assert.deepEqual(sourceBytes[0],audio);
  const history=await app.call('room/messages',{cookie});
  assert.equal(history.status,200);
  assert.doesNotMatch(JSON.stringify(history.body),/院子里的桂花/);
  await page.setViewportSize({width:568,height:260});
  await page.waitForFunction(()=>Math.abs(document.querySelector('.room')!.clientHeight-260)<2);
  const [textBox,closeBox]=await Promise.all([result.boundingBox(),button(page,'关闭').boundingBox()]);
  assert.ok(textBox&&textBox.x>=0&&textBox.y>=0&&textBox.x+textBox.width<=568&&textBox.y+textBox.height<=260);
  assert.ok(closeBox&&closeBox.x>=0&&closeBox.y>=0&&closeBox.y+closeBox.height<=260);
  await button(page,'关闭').click();
  await open(1);
  assert.equal(await result.count(),0);
  assert.equal(requests.length,1);
  await button(page,'关闭').click();
  await open(2);
  await button(page,'转文字').click();
  await second.promise;
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await words(page).waitFor({state:'detached'});
  hidden.resolve('后台迟到文字');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await button(page,'转文字').waitFor();
  assert.equal(await page.getByText('后台迟到文字',{exact:true}).count(),0);
  assert.equal(requests.length,2);
  await button(page,'转文字').click();
  await third.promise;
  assert.equal((await app.call('room/messages/2',{method:'DELETE',cookie})).status,200);
  await page.locator('#msg-2.withdrawn').waitFor();
  await words(page).waitFor({state:'detached'});
  recalled.resolve('撤回迟到文字');
  assert.equal(await page.getByText('撤回迟到文字',{exact:true}).count(),0);
  assert.equal(requests.length,3);
  assert.deepEqual(pageErrors,[]);
});

test('同成员重登重新核对之前不会显示旧转写或发起新转写', {timeout:30_000},async t=>{
  const pending=Promise.withResolvers<string>(), started=Promise.withResolvers<void>();
  const blocked=Promise.withResolvers<void>();
  t.after(()=>{pending.resolve('旧会话迟到文字');blocked.resolve();});
  const {app,page,open,signIn,logoutState,requests}=await fixture(t,async()=>{
    started.resolve();return pending.promise;
  });
  await signIn();
  const before=await (await page.request.get(app.origin+'/api/room')).json() as {transcriptionScope:string};
  await open(1);
  await button(page,'转文字').click();
  await started.promise;
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await words(page).waitFor({state:'detached'});
  // Another independently issued login replaces the cookie without explicitly
  // revoking the old socket. Exercise the foreground identity check itself.
  await page.context().clearCookies();
  const login=await page.request.post(app.origin+'/api/session',{
    headers:{Origin:app.origin},data:{...app.accounts[0],remember:false},
  });
  assert.equal(login.status(),200);
  const after=await (await page.request.get(app.origin+'/api/room')).json() as {transcriptionScope:string};
  assert.ok(after.transcriptionScope&&before.transcriptionScope!==after.transcriptionScope);
  await page.route(app.origin+'/api/room',async route=>{
    await blocked.promise;await route.continue().catch(()=>undefined);
  });
  const check=page.waitForRequest(request=>request.method()==='GET'&&request.url()===app.origin+'/api/room');
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await check;
  pending.resolve('旧会话迟到文字');
  assert.equal(await words(page).count(),0);
  assert.equal(await page.getByText('旧会话迟到文字',{exact:true}).count(),0);
  blocked.resolve();
  await logoutState();
  assert.equal(requests.length,1);
});

test('浏览器离线即时清掉结果和在途请求，恢复连接重新核对才可点按', {timeout:35_000}, async t=>{
  const pending=Promise.withResolvers<string>();
  const working=Promise.withResolvers<boolean>(), cancelled=Promise.withResolvers<boolean>();
  t.after(()=>pending.resolve('离线迟到文字'));
  let calls=0;
  const {app,page,open,signIn,requests}=await fixture(t,async(_source,signal)=>{
    if (++calls===1) return '第一次已显示的转写';
    signal.addEventListener('abort',()=>cancelled.resolve(true),{once:true});
    working.resolve(true);
    return pending.promise;
  });
  await signIn();
  await open(1);
  const url=app.origin+'/api/room';
  async function reconnect() {
    const release=Promise.withResolvers<void>();
    t.after(()=>release.resolve());
    const intercept=async(route:Route)=>{await release.promise;await route.continue().catch(()=>undefined);};
    await page.route(url,intercept);
    const checked=page.waitForRequest(req=>req.method()==='GET'&&req.url()===url);
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await checked;
    assert.equal(await words(page).count(),0);
    const count=requests.length;
    release.resolve();
    await button(page,'转文字').waitFor();
    await page.unroute(url,intercept);
    assert.equal(requests.length,count);
  }

  await button(page,'转文字').click();
  await page.getByText('第一次已显示的转写',{exact:true}).waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
  await words(page).waitFor({state:'detached'});
  assert.equal(await page.getByText('第一次已显示的转写',{exact:true}).count(),0);
  assert.equal(await page.getByText('正在重连',{exact:true}).count(),0);
  await reconnect();

  const inFlight=page.waitForRequest(req=>req.url().endsWith(path(1)));
  await button(page,'转文字').click();
  await inFlight;
  await button(page,'正在转写…').waitFor();
  assert.equal(await Promise.race([working.promise,wait(5000,false,{ref:false})]),true);
  await page.evaluate(()=>window.dispatchEvent(new Event('offline')));
  await words(page).waitFor({state:'detached'});
  assert.equal(await Promise.race([cancelled.promise,wait(5000,false,{ref:false})]),true,
    '离线后应中止仍在处理的请求');
  pending.resolve('离线迟到文字');
  await reconnect();
  assert.equal(await page.getByText('离线迟到文字',{exact:true}).count(),0);
  assert.equal(requests.length,2);
  assert.equal(calls,2);
});

test('打开菜单及前台核对刚结束时，连续点击不会误触转写', {timeout:25_000}, async t=>{
  const {page,open,signIn,requests}=await fixture(t,async()=>'用户明确点按后的文字');
  await signIn();
  async function tapAsMenuAppears() {
    await page.evaluate(()=>{
      delete document.documentElement.dataset.asrOpening;
      const observe=new MutationObserver(()=>{
        const entry=document.querySelector<HTMLButtonElement>('.voice-words button');
        if (!entry) return;
        observe.disconnect();
        document.documentElement.dataset.asrOpening=entry.disabled?'locked':'active';
        entry.click();
        entry.click();
      });
      observe.observe(document.body,{childList:true,subtree:true});
    });
  }
  async function assertGuard(count:number) {
    const state=page.locator('html[data-asr-opening]');
    await state.waitFor();
    assert.equal(await state.getAttribute('data-asr-opening'),'locked');
    assert.equal(requests.length,count);
  }

  await tapAsMenuAppears();
  await open(1);
  await assertGuard(0);
  await button(page,'转文字').click();
  await page.getByText('用户明确点按后的文字',{exact:true}).waitFor();
  assert.equal(requests.length,1);
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await words(page).waitFor({state:'detached'});
  await tapAsMenuAppears();
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await assertGuard(1);
  await button(page,'转文字').click();
  await page.getByText('用户明确点按后的文字',{exact:true}).waitFor();
  assert.equal(requests.length,2);
});
