import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Locator } from 'playwright-core';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';
import { loadAssets } from '../../apps/server/main.ts';
import type { MessagePage } from '../../packages/contracts/chat.ts';

test('手机窗口、键盘与多选照片，逐张预览、重排、按序重试和重启后读取', {timeout:90000}, async t => {
  const app = await boot({assets:await loadAssets()});
  const browser = await launch();
  t.after(async()=>{ await browser.close(); await app.cleanup(); });
  const b = await app.login(app.accounts[1]);
  const context = await browser.newContext({isMobile:true,hasTouch:true,viewport:{width:390,height:720}});
  const p = await context.newPage();
  p.setDefaultTimeout(6500);
  await p.addInitScript(() => {
    Object.defineProperty(AbortSignal,'any',{value:undefined});
    Object.defineProperty(AbortSignal,'timeout',{value:undefined});
  });
  let insetsReplaced = 0;
  await p.route('**/assets/*.css',async route => {
    const response = await route.fetch();
    const css = (await response.text()).replace(/env\(safe-area-inset-(top|right|bottom|left)(?:,\s*[^)]*)?\)/g,(_env,side:string)=>{
      insetsReplaced++;
      return 'var(--test-safe-'+side+',0px)';
    });
    await route.fulfill({response,body:css});
  });
  await p.goto(app.origin);
  const button = (name:string) => p.getByRole('button',{name,exact:true});
  await p.getByLabel('账号').fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button('登录').click();
  await p.getByText('对方不在线',{exact:true}).waitFor();
  for (const [width,height] of [[320,530],[360,575],[390,844],[430,760],[844,390],[915,412],[375,310]]) {
    await p.setViewportSize({width,height});
    await p.locator('.composer textarea').focus();
    await p.waitForFunction(h=> Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
    assert.ok(await p.evaluate(()=> {
      const field = document.querySelector('textarea')!;
      return parseFloat(getComputedStyle(field).fontSize) >= 16 && document.documentElement.scrollWidth <= innerWidth &&
        ['.room','.topbar','.timeline','.composer','.composer-row'].every(s=>{
          const el=document.querySelector(s)!;
          const r=el.getBoundingClientRect();
          return r.height>15 && r.top>=-1 && r.bottom<=innerHeight+1 && el.scrollWidth<=el.clientWidth+1;
        });
    }), width+'x'+height);
  }
  await p.setViewportSize({width:360,height:650});
  await button('更多功能').click();
  const chooser = p.waitForEvent('filechooser');
  await button('选择图片').click();
  const picker = await chooser;
  assert.ok(picker.isMultiple());
  const widths = [160, 224, 288];
  const files = await Promise.all(widths.map(async (width, index) => ({
    name: 'synthetic-' + width + '.webp',
    mimeType: 'image/webp',
    buffer: await sharp({ create: { width, height: 128, channels: 3,
      background: ['#cf5954', '#5a8a79', '#476b93'][index] } }).webp().toBuffer(),
  })));
  await picker.setFiles(files);
  await button('移除第2张').click();
  const next = p.waitForEvent('filechooser');
  await button('继续添加').click();
  await (await next).setFiles(files[1]);
  await p.getByText('已选 3 张',{exact:false}).first().waitFor();
  assert.equal(await p.locator('.photo-tile').count(),3);
  const thumbnails = p.locator('.photo-tile img');
  await thumbnails.evaluateAll(images=>Promise.all(images.map(img=>(img as HTMLImageElement).decode())));
  const thumbnailsInOrder = () => thumbnails.evaluateAll(images => images.map(img => (img as HTMLImageElement).src));
  const [firstPhoto, secondPhoto, thirdPhoto] = await thumbnailsInOrder();
  if (process.env.NF_SHOTS) await p.screenshot({path:join(process.env.NF_SHOTS,'photos.png')});

  await button('查看第2张大图').tap();
  const viewer = p.getByRole('dialog', { name: '待发送照片' });
  const stage = viewer.locator('.draft-photo-stage');
  const shownPhoto = viewer.getByRole('img', { name: '待发送图片大图' });
  await viewer.getByText('2 / 3', { exact: true }).waitFor();
  await shownPhoto.evaluate(img => (img as HTMLImageElement).decode());
  assert.equal(await shownPhoto.getAttribute('src'), secondPhoto);
  assert.ok(insetsReplaced>0);
  for (const [width,height,top=0,right=0,bottom=0,left=0] of [
    [320,225],[320,740],[390,844],[430,810],[720,210],[1280,800],
    [320,225,39,0,24,0],[320,740,39,0,24,0],[568,260,12,49,18,52],[720,210,24,43,19,54],
  ]) {
    await p.evaluate(safe=>{
      for(const [side,n] of Object.entries(safe))document.documentElement.style.setProperty('--test-safe-'+side,n+'px');
    },{top,right,bottom,left});
    await p.setViewportSize({width,height});
    await p.waitForFunction(h=>Math.abs(document.querySelector('.draft-photo-viewer')!.clientHeight-h)<2,height);
    for (const percent of [100,125,150,200]) {
      await p.evaluate(n=>document.documentElement.style.fontSize=n+'%',percent);
      assert.ok(await viewer.evaluate((el,{top,right,bottom,left})=>{
        const image=el.querySelector('.draft-photo-stage')!.getBoundingClientRect();
        return image.height>=36 && image.left>=left && image.right<=innerWidth-right &&
          [...el.querySelectorAll('button')].every(control=>{
            const r=control.getBoundingClientRect();
            return r.top>=top && r.bottom<=innerHeight-bottom && r.left>=left && r.right<=innerWidth-right &&
              r.width>=44 && r.height>=44 && control.scrollWidth<=control.clientWidth+1 &&
              control.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
          });
      },{top,right,bottom,left}), width+'x'+height+' at '+percent+'% top '+top);
    }
  }
  await p.evaluate(()=>{
    for (const side of ['top','right','bottom','left']) document.documentElement.style.removeProperty('--test-safe-'+side);
  });
  await p.setViewportSize({width:320,height:740});
  await button('后移一位').tap();
  await viewer.getByText('3 / 3',{exact:true}).waitFor();
  assert.equal(await shownPhoto.getAttribute('src'),secondPhoto);
  await button('前移一位').tap();
  await viewer.getByText('2 / 3',{exact:true}).waitFor();
  await button('放大图片').tap();
  await button('还原图片').tap();
  await p.evaluate(()=>document.documentElement.style.removeProperty('font-size'));
  await p.setViewportSize({ width: 360, height: 650 });
  await button('放大图片').tap();
  assert.ok(await stage.evaluate(el => el.scrollWidth > el.clientWidth &&
    el.scrollHeight > el.clientHeight && el.scrollLeft > 0 && el.scrollTop > 0));
  await button('还原图片').tap();

  const bounds = await stage.boundingBox();
  assert.ok(bounds);
  const touch = await context.newCDPSession(p);
  const touchPoint = (fraction: number) => [{ x: bounds.x + bounds.width * fraction, y: bounds.y + bounds.height / 2 }];
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: touchPoint(.8) });
  for (const fraction of [.65, .5, .35, .2]) {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: touchPoint(fraction) });
  }
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
  await viewer.getByText('3 / 3', { exact: true }).waitFor();
  assert.equal(await shownPhoto.getAttribute('src'), thirdPhoto);
  await p.keyboard.press('ArrowLeft');
  await viewer.getByText('2 / 3', { exact: true }).waitFor();
  await button('后移一位').tap();
  await viewer.getByText('3 / 3', { exact: true }).waitFor();
  assert.equal(await shownPhoto.getAttribute('src'), secondPhoto);
  await button('上一张').tap();
  await button('前移一位').tap();
  await viewer.getByText('1 / 3', { exact: true }).waitFor();
  assert.equal(await shownPhoto.getAttribute('src'), thirdPhoto);
  await p.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  assert.deepEqual(await thumbnailsInOrder(), [thirdPhoto, firstPhoto, secondPhoto]);
  assert.ok(await button('查看第3张大图').evaluate(el => el === document.activeElement));

  await button('查看第2张大图').tap();
  const caller = app.connect(b);
  try {
    await caller.open();
    const callId = randomUUID();
    caller.send({ type: 'call.invite', callId, media: 'audio' });
    await p.getByTestId('answer').waitFor();
    await viewer.waitFor({ state: 'detached' });
    await p.waitForFunction(() => document.activeElement?.getAttribute('data-testid') === 'minimize-call');
    await button('拒绝').tap();
    await caller.next(event => event.type === 'call.finished' && event.callId === callId);
    await p.getByTestId('call-layer').waitFor({ state: 'detached' });
    await p.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看第2张大图');
  } finally {
    await caller.close();
  }
  assert.deepEqual(await thumbnailsInOrder(), [thirdPhoto, firstPhoto, secondPhoto]);

  const uploads: number[] = [];
  const firstUpload = Promise.withResolvers<void>();
  await p.route(url => url.pathname === '/api/room/attachments' && url.searchParams.get('kind') === 'image', async route => {
    const body = route.request().postDataBuffer();
    const photo = files.findIndex(file => body?.equals(file.buffer));
    assert.notEqual(photo, -1);
    const attempt = uploads.push(photo);
    if (attempt === 1) await firstUpload.promise;
    if (attempt === 2 || attempt === 5) await route.abort('internetdisconnected');
    else await route.continue();
  });
  try {
    await p.getByTestId('send-media').click();
    const queued = p.getByRole('img', { name:'排队中的照片', exact:true });
    await queued.nth(1).waitFor();
    assert.equal(await queued.count(), 2);
  } finally {
    firstUpload.resolve();
  }
  await button('发送失败 · 重试').waitFor();
  assert.deepEqual(uploads, [1, 0]);
  assert.equal(await p.locator('.image-bubble').count(), 1);
  await p.getByRole('img', { name:'排队中的照片', exact:true }).waitFor();
  await button('发送失败 · 重试').click();
  await p.locator('.image-bubble').nth(2).waitFor();
  assert.deepEqual(uploads, [1, 0, 0, 2]);
  await p.locator('li.pending').waitFor({state:'detached'});
  const history = async () => (await app.call('room/messages?filter=images',{cookie:b})).body as MessagePage;
  assert.deepEqual((await history()).messages.map(m => m.attachment?.width), [224, 160, 288]);

  const textDraft = p.getByRole('textbox', { name: '消息' });
  await textDraft.fill('保留的合成文字草稿');
  await p.locator('.composer-file').setInputFiles([files[0], files[2]]);
  await p.getByTestId('send-media').click();
  await button('发送失败 · 重试').waitFor();
  assert.deepEqual(uploads, [1, 0, 0, 2, 0]);
  await button('取消首张，继续发送其余 1 张').tap();
  await p.locator('.image-bubble').nth(3).waitFor();
  await p.locator('li.pending').waitFor({ state: 'detached' });
  assert.deepEqual(uploads, [1, 0, 0, 2, 0, 2]);
  assert.equal(await textDraft.inputValue(), '保留的合成文字草稿');
  const before = await history();
  assert.deepEqual(before.messages.map(m => m.attachment?.width), [224, 160, 288, 288]);
  await p.close();
  // Keep the browser context alive so speculative connections exercise shutdown.
  await app.restart();
  const after = await history();
  assert.deepEqual(after,before);
  for (const m of after.messages) {
    const loaded = await app.call('room/attachments/'+m.attachment!.id,{cookie:b});
    assert.equal(loaded.status,200);
    assert.equal((loaded.body as Buffer).length,m.attachment!.bytes);
  }
});

test('长引用和手机键盘同时出现，取消与发送必须在可见范围内且能点中', {timeout:45000}, async t => {
  const app = await boot({assets:await loadAssets()});
  const browser = await launch();
  t.after(async()=>{ await browser.close(); await app.cleanup(); });
  const [a,b] = await Promise.all(app.accounts.map(async account => {
    const p = await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:360,height:640}});
    p.setDefaultTimeout(6000);
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(account.login);
    await p.getByLabel('密码',{exact:true}).fill(account.password);
    await p.getByRole('button',{name:'登录',exact:true}).tap();
    return p;
  }));
  const button = (name:string) => a.getByRole('button',{name,exact:true});
  await a.getByText('已连接',{exact:true}).waitFor();
  const quote = '合成测试'.repeat(14);
  await b.locator('textarea').fill(quote);
  await b.getByRole('button',{name:'发送',exact:true}).tap();
  const draft = '测试'.repeat(50);
  for (const lamp of [false,true]) {
    if (lamp) {
      await b.getByRole('button',{name:'开启我的小灯'}).tap();
      await button('只给TA留言').waitFor();
    }
    await a.locator('li p').first().tap();
    await button('引用回复').tap();
    await a.locator('textarea').fill(draft);
    for (const [width,height] of [[320,480],[360,310],[390,335],[360,260],[320,225],[720,210]]) {
      await a.setViewportSize({width,height});
      await a.waitForFunction(h=>Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
      // tap() alone will silently scroll an off-screen button into view.
      for (const name of ['发送','取消回复']) {
        assert.ok(await button(name).evaluate(el=>{
          const r=el.getBoundingClientRect();
          return r.x>=0 && r.y>=0 && r.bottom<=innerHeight && r.right<=innerWidth &&
            el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
        }),[width,height,lamp,name].join('/'));
      }
    }
    await button('取消回复').tap();
    assert.equal(await a.locator('textarea').inputValue(),draft);
    await a.setViewportSize({width:360,height:640});
    await a.locator('textarea').fill('');
  }
  await a.locator('li p').first().tap();
  await button('引用回复').tap();
  await a.setViewportSize({width:360,height:310});
  await a.locator('textarea').fill('合成回复');
  await button('发送').tap();
  assert.ok((await b.locator('.quotation').first().innerText()).includes(quote));
});

test('本机提醒识别过期订阅、允许修复和自测，微信不支持时给出入口', {timeout:40000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  for(const wechat of [true,false]){
    const p=await browser.newPage({viewport:{width:320,height:640},isMobile:true,hasTouch:true,
      userAgent:wechat?'Android MicroMessenger/8.0':'Mobile Browser'});
    p.setDefaultTimeout(5000);
    await p.addInitScript(unsupported=>{
      const fake={endpoint:'https://web.push.apple.com/synthetic',options:{applicationServerKey:new Uint8Array([1,2,3]).buffer}};
      const reg={pushManager:{getSubscription:async()=>fake}};
      Object.defineProperty(navigator,'serviceWorker',{value:{ready:Promise.resolve(reg),register:async()=>reg,getRegistration:async()=>reg}});
      Object.defineProperty(window,'Notification',{value:{permission:'granted',requestPermission:async()=>'granted'}});
      if(unsupported) Reflect.deleteProperty(window,'PushManager');
      else Object.defineProperty(window,'PushManager',{value:{}});
    },wechat);
    let repairs=0,tests=0;
    await p.route('**/api/me/push',async route=>{
      if(route.request().method()==='PUT')repairs++;
      await route.fulfill({json:{publicKey:'AQID',enabled:!wechat,revision:randomUUID(),fingerprint:repairs?createHash('sha256').update('https://web.push.apple.com/synthetic').digest('hex'):'0'.repeat(64)}});
    });
    await p.route('**/api/me/push/test',async route=>{tests++;await route.fulfill({json:{result:'accepted'}});});
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
    await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
    const click=(name:string)=>p.getByRole('button',{name,exact:true}).tap();
    await click('登录');await click('更多');await click('登录管理');
    if(wechat)await p.getByText(/微信里不能开启/).waitFor();
    else{
      await click('重新连接提醒');
      await click('发一条本机测试通知');
      await p.getByText(/推送服务已接收/).waitFor();
      assert.equal(repairs,1);assert.equal(tests,1);
    }
    await p.close();
  }
});

test('手机顶边随房间配色同步，切页、重载和退出不残留旧色', {timeout:45000}, async t => {
  const app = await boot({assets:await loadAssets()});
  const browser = await launch();
  t.after(async()=>{ await browser.close(); await app.cleanup(); });
  const p = await browser.newPage({isMobile:true,hasTouch:true,colorScheme:'dark',
    viewport:{width:393,height:793},deviceScaleFactor:3});
  p.setDefaultTimeout(5000);
  await p.goto(app.origin);
  const click = (name:string) => p.getByRole('button',{name,exact:true}).click();
  const color = () => p.locator('meta[name="theme-color"]').getAttribute('content');
  const edge = async (selector:string, hex:string, scheme:string) => {
    const bar=p.locator(selector);
    await bar.waitFor();
    const state=await bar.evaluate(header=>{
      const style=getComputedStyle(header), rect=header.getBoundingClientRect();
      const surfaces=[document.documentElement,document.body,document.querySelector('#root')!];
      return {fill:style.backgroundColor, back:surfaces.map(el=>getComputedStyle(el).backgroundColor),
        scheme:getComputedStyle(document.documentElement).colorScheme,
        position:style.position, top:rect.top,width:rect.width,height:rect.height};
    });
    const rgb='rgb('+[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)).join(', ')+')';
    assert.equal(state.fill,rgb);
    assert.deepEqual(state.back,[rgb,rgb,rgb]);
    assert.equal(state.scheme,scheme);
    assert.equal(await color(),hex);
    assert.equal(state.position,'sticky');
    assert.equal(state.top,0);
    assert.equal(state.width,393);
    assert.ok(state.height>=44 && state.height<=70);
  };
  await p.getByLabel('账号').fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click('登录');
  await edge('.topbar','#fffaf5','light');
  const height=(await p.locator('.topbar').boundingBox())!.height;
  for (const [name,hex,scheme] of [['雨后青梅','#f5faf3','light'],['月光小夜曲','#2d2935','dark']]) {
    await click('更多');
    await click('外观与头像');
    const saved=p.waitForResponse(r=>r.url().endsWith('/me/look') && r.request().method()==='PUT');
    await click(name);
    assert.ok((await saved).ok());
    await click('关闭');
    await edge('.topbar',hex,scheme);
    assert.equal((await p.locator('.topbar').boundingBox())!.height,height);
    await click('打开我们');
    await edge('.business-page>header',hex,scheme);
    await click('关闭');
  }
  await p.emulateMedia({colorScheme:'light'});
  await p.reload();
  await edge('.topbar','#2d2935','dark');
  await click('更多');
  await click('退出');
  await p.getByLabel('账号').waitFor();
  assert.equal(await color(),'#fffaf5');
  assert.equal(await p.locator('html').getAttribute('data-room-theme'),null);
});

test('快捷发送只提交聊天文字，保留换行、输入法、引用、留言与重试', {timeout:60000}, async t => {
  const app = await boot({assets:await loadAssets()});
  const browser = await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const [desktop,phone] = await Promise.all(app.accounts.map(async (account,i)=>{
    const p=await browser.newPage(i ? {isMobile:true,hasTouch:true,viewport:{width:320,height:530}} : {});
    p.setDefaultTimeout(6000);
    await p.goto(app.origin);
    await p.getByLabel('账号').fill(account.login);
    await p.getByLabel('密码',{exact:true}).fill(account.password);
    await p.getByRole('button',{name:'登录'}).click();
    await p.getByText('已连接',{exact:true}).waitFor();
    return p;
  }));
  const field = desktop.locator('.composer textarea');
  const mobile = phone.locator('.composer textarea');
  const button = (name:string) => phone.getByRole('button',{name,exact:true});
  await field.fill('第一行');
  await field.press('Shift+Enter');
  await field.pressSequentially('abc');
  assert.equal(await field.inputValue(),'第一行\nabc');
  await field.press('Enter');
  assert.equal(await field.inputValue(),'');
  await phone.locator('#msg-1').waitFor();
  assert.equal(await phone.locator('#msg-1 p').textContent(),'第一行\nabc');
  assert.equal(await mobile.getAttribute('enterkeyhint'),'send');
  await mobile.fill('   ');
  await mobile.press('Enter');
  await mobile.fill('语句待确认');
  await mobile.evaluate(el=>{
    const event = {bubbles:true,cancelable:true,key:'Enter'};
    el.dispatchEvent(new KeyboardEvent('keydown',{...event,repeat:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{...event,keyCode:229}));
    el.dispatchEvent(new InputEvent('beforeinput',{...event,inputType:'insertLineBreak'}));
    el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',{...event,isComposing:true}));
    el.dispatchEvent(new InputEvent('beforeinput',{...event,inputType:'insertParagraph',isComposing:true}));
    el.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
    el.dispatchEvent(new KeyboardEvent('keydown',event));
    el.dispatchEvent(new InputEvent('beforeinput',{...event,inputType:'insertFromPaste',data:'a\nb'}));
  });
  await phone.waitForTimeout(120);
  assert.equal(await mobile.inputValue(),'语句待确认');
  assert.equal(await phone.locator('li.line').count(),1);
  await mobile.evaluate(el=>(el as HTMLTextAreaElement).setSelectionRange(2,3));
  await button('换行').tap();
  assert.equal(await mobile.inputValue(),'语句\n确认');
  assert.ok(await mobile.evaluate(el=>el===document.activeElement && (el as HTMLTextAreaElement).selectionStart===3));
  assert.ok(await phone.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await desktop.getByRole('button',{name:'开启我的小灯'}).click();
  await button('只给TA留言').tap();
  await phone.locator('#msg-1 p').tap();
  await button('引用回复').tap();
  const attempts: {clientMessageId:string;replyPolicy:string;replyToSeq:number}[]=[];
  await phone.route('**/api/room/messages',route=>{
    if (route.request().method()!=='POST') return route.continue();
    attempts.push(route.request().postDataJSON());
    return attempts.length===1 ? route.abort('internetdisconnected') : route.continue();
  });
  await mobile.focus();
  await mobile.evaluate(el=>{
    for (const inputType of ['insertLineBreak','insertParagraph']) {
      el.dispatchEvent(new InputEvent('beforeinput',{inputType,bubbles:true,cancelable:true}));
    }
  });
  await button('发送失败 · 重试').tap();
  await desktop.locator('#msg-2 .quotation').waitFor();
  assert.equal(attempts.length,2);
  assert.equal(attempts[0].clientMessageId,attempts[1].clientMessageId);
  assert.equal(attempts[0].replyPolicy,'human-only');
  assert.equal(attempts[0].replyToSeq,1);
  assert.equal(await mobile.inputValue(),'');
  assert.equal(await desktop.locator('li.line').count(),2);
});

test('照片上传后消息未提交、已提交但回执丢失，原编号重试且只显示一次', {timeout:45000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const page=await browser.newPage();
  const peer=await app.login(app.accounts[1]);
  page.setDefaultTimeout(6000);
  let uploads=0;
  let dropBroadcast=false;
  await page.routeWebSocket('**/ws', ws=>{
    const server=ws.connectToServer();
    server.onMessage(data=>{
      if (dropBroadcast && typeof data==='string' && JSON.parse(data).type==='message') return;
      ws.send(data);
    });
  });
  await page.goto(app.origin);
  await page.getByLabel('账号').fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await page.getByRole('button',{name:'登录'}).click();
  await page.getByText('对方不在线',{exact:true}).waitFor();
  const posted: {attachmentId:string;clientMessageId:string}[]=[];
  const statuses:number[]=[];
  await page.route('**/api/room/attachments?kind=image',route=>{uploads++;return route.continue();});
  await page.route('**/api/room/messages', async route=>{
    if (route.request().method()!=='POST') return route.continue();
    const attempt=posted.push(route.request().postDataJSON());
    if (attempt===1) return route.abort('internetdisconnected');
    const res=await route.fetch();
    statuses.push(res.status());
    if (attempt===3 || attempt===5) return route.abort('connectionreset');
    await route.fulfill({response:res});
  });
  const sendPhoto=async (width:number)=>{
    const buffer=await sharp({create:{width,height:120,channels:3,background:'#b55242'}}).png().toBuffer();
    await page.locator('.composer-file').setInputFiles({name:'test.png',mimeType:'image/png',buffer});
    await page.getByTestId('send-media').click();
  };
  const retry=page.getByRole('button',{name:'发送失败 · 重试'});
  await sendPhoto(150);
  await retry.click();
  await page.locator('#msg-1 .image-bubble').waitFor();
  assert.equal(uploads,1);
  assert.deepEqual(posted[0],posted[1]);
  dropBroadcast=true;
  await sendPhoto(180);
  await retry.click();
  await page.locator('#msg-2 .image-bubble').waitFor();
  assert.equal(uploads,2);
  assert.deepEqual(posted[2],posted[3]);
  dropBroadcast=false;
  await sendPhoto(220);
  await page.locator('#msg-3 .image-bubble').waitFor();
  await page.locator('li.pending').waitFor({state:'detached'});
  assert.equal(uploads,3);
  assert.deepEqual(statuses,[201,201,200,201]);
  const history=(await app.call('room/messages?filter=images',{cookie:peer})).body as MessagePage;
  assert.deepEqual(history.messages.map(m=>m.attachment?.width),[150,180,220]);
  assert.deepEqual(history.messages.map(m=>m.clientMessageId),[posted[0],posted[2],posted[4]].map(p=>p.clientMessageId));
});

test('输入和待发照片防误退出，取消退出保留原稿，清空后恢复正常', {timeout:35000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const p=await browser.newPage({viewport:{width:320,height:480},hasTouch:true,isMobile:true});
  p.setDefaultTimeout(4000);
  const tap=(name:string)=>p.getByRole('button',{name,exact:true}).tap();
  const guarded=()=>p.evaluate(()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
  await p.goto(app.origin);
  await p.getByLabel('账号').fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await tap('登录');
  await p.getByText('对方不在线',{exact:true}).waitFor();
  assert.equal(await guarded(),false);
  const field=p.locator('.composer textarea');
  await field.fill('合成草稿');
  await tap('更多');
  await tap('退出');
  await tap('继续聊天');
  assert.equal(await field.inputValue(),'合成草稿');
  assert.equal(await guarded(),true);
  await field.fill('');
  const buffer=await sharp({create:{width:100,height:100,channels:3,background:'#ed9a92'}}).png().toBuffer();
  await p.locator('.composer-file').setInputFiles({name:'test.png',mimeType:'image/png',buffer});
  await p.getByTestId('send-media').waitFor();
  await tap('更多');
  await tap('退出');
  await tap('继续聊天');
  assert.equal(await guarded(),true);
  await tap('移除第1张');
  await field.waitFor();
  await p.waitForFunction(()=>window.dispatchEvent(new Event('beforeunload',{cancelable:true})));
  await field.fill('临时改写测试');
  await field.press('Enter');
  await p.locator('#msg-1 .meta').tap();
  await tap('撤回');
  await tap('撤回并重新编辑');
  const rewrite=p.getByLabel('重新编辑消息');
  await rewrite.fill('保留这份改写');
  const peer=app.connect(await app.login(app.accounts[1]));
  try {
    await peer.open();
    const callId=randomUUID();
    peer.send({type:'call.invite',callId,media:'audio'});
    await p.getByTestId('answer').waitFor();
    await p.locator('dialog[open]').waitFor({state:'detached'});
    await p.waitForFunction(()=>document.activeElement?.getAttribute('data-testid')==='minimize-call');
    await tap('缩小通话');
    await rewrite.waitFor();
    await p.locator('dialog[open]').getByRole('button',{name:'返回通话'}).tap();
    await p.getByTestId('answer').waitFor();
    await tap('拒绝');
    await peer.next(e=>e.type==='call.finished'&&e.callId===callId);
    await rewrite.waitFor();
    assert.equal(await rewrite.inputValue(),'保留这份改写');
    assert.equal(await guarded(),true);
    await p.keyboard.press('Escape');
    await tap('继续编辑');
    assert.equal(await rewrite.inputValue(),'保留这份改写');
    await tap('关闭');
    await tap('放弃改写');
    await rewrite.waitFor({state:'detached'});
  } finally { await peer.close(); }
  await field.fill('临时文字');
  await tap('更多');
  await tap('退出');
  await tap('仍要退出');
  await p.getByLabel('账号').waitFor();
  assert.equal(await guarded(),false);
});

test('横屏和短浏览窗口的安全区内，业务页、输入和大图控制仍可用', {timeout:60000}, async t => {
  const app = await boot({assets:await loadAssets()});
  const browser = await launch();
  t.after(async()=>{ await browser.close(); await app.cleanup(); });
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  assert.equal((await app.call('me/look',{cookie:a,method:'PUT',input:{theme:'peach',faces:{a:0,b:1},large:true}})).status,200);
  const photo = await sharp({create:{width:32,height:22,channels:3,background:'#da8853'}}).png().toBuffer();
  const uploaded = await app.call('room/attachments?kind=image',{cookie:b,method:'POST',raw:photo,contentType:'image/png'});
  assert.equal(uploaded.status,201);
  const {attachment} = uploaded.body as {attachment:{id:string}};
  assert.equal((await app.call('room/messages',{cookie:b,method:'POST',
    input:{attachmentId:attachment.id,clientMessageId:randomUUID(),replyPolicy:'human-only'}})).status,201);
  assert.equal((await app.call('room/messages',{cookie:b,method:'POST',
    input:{body:'合成大字号消息',clientMessageId:randomUUID(),replyPolicy:'human-only'}})).status,201);

  const page = await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:640}});
  page.setDefaultTimeout(5000);
  let insetsReplaced = 0;
  await page.route('**/assets/*.css',async route => {
    const response = await route.fetch();
    const css = (await response.text()).replace(/env\(safe-area-inset-(top|right|bottom|left)(?:,\s*[^)]*)?\)/g,(_env,side:string)=>{
      insetsReplaced++;
      return 'var(--test-safe-'+side+',0px)';
    });
    await route.fulfill({response,body:css});
  });
  await page.goto(app.origin);
  const button = (name:string) => page.getByRole('button',{name,exact:true});
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button('登录').tap();
  await page.locator('.room.large').waitFor();
  assert.ok(insetsReplaced>0,'应在构建的 CSS 中替换系统安全区');
  const draft = page.locator('.composer textarea');
  const checks:string[] = [];
  for (const [width,height,left,right,top,bottom] of [
    [320,640,0,0,39,24], [568,260,52,49,12,18], [844,390,47,68,0,21], [915,412,76,28,0,21],
    [720,245,54,43,24,19],
  ]) {
    const insets = {left,right,top,bottom};
    await page.setViewportSize({width,height});
    await page.evaluate(({insets,width})=>{
      const root=document.documentElement;
      root.style.fontSize=width<400?'150%':'125%';
      for (const [side,pixels] of Object.entries(insets)) root.style.setProperty('--test-safe-'+side,pixels+'px');
    },{insets,width});
    await page.waitForFunction(h=> Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
    async function within(locator: Locator, label: string, clickable = true) {
      const result = await locator.evaluate((el,{left,right,top,bottom,clickable})=>{
        const r=el.getBoundingClientRect();
        const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if (r.left>=left-1 && r.top>=top-1 && r.right<=innerWidth-right+1 && r.bottom<=innerHeight-bottom+1
          && (!clickable || el.contains(hit))) return null;
        return [r.left,r.top,r.right,r.bottom].map(Math.round).join(',');
      },{...insets,clickable});
      if (result) checks.push(width+'×'+height+' '+label+' ['+result+']');
    }
    await draft.fill('合成待发文字');
    await within(draft,'聊天输入框');
    await within(button('发送'),'发送');
    await within(button('更多'),'更多');
    assert.ok(await page.locator('#msg-2 .bubble.text').evaluate(el=>
      parseFloat(getComputedStyle(el).fontSize)>parseFloat(getComputedStyle(document.documentElement).fontSize)));
    await draft.fill('');
    await button('更多功能').tap();
    await within(button('选择图片'),'短屏工具栏中的选择图片');
    await button('更多功能').tap();
    await draft.fill('合成待发文字');
    await button('更多').tap();
    await within(page.locator('.sheet.menu header .round').last(),'短屏菜单关闭');
    await button('搜索聊天记录').tap();
    await within(button('返回'),'业务页返回');
    await within(button('关闭'),'业务页关闭');
    await within(page.locator('.business-page h1'),'业务页标题',false);
    const search = page.getByRole('searchbox');
    await search.fill('合成');
    await within(search,'搜索输入框');
    if (!await page.locator('.page-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth+1)) checks.push(width+'×'+height+' 业务页横向溢出');
    await button('关闭').tap();
    assert.equal(await draft.inputValue(),'合成待发文字');
    await button('查看大图').tap();
    await within(button('关闭大图'),'大图关闭');
    await button('关闭大图').tap();
  }
  assert.deepEqual(checks,[]);
});

test('长文字不截断、不误发，聊天和撤回改写均保留原稿', {timeout:45000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const [p,peer]=await Promise.all(app.accounts.map(async (account,i)=>{
    const page=await browser.newPage(i ? {} : {viewport:{width:320,height:530},isMobile:true,hasTouch:true});
    page.setDefaultTimeout(5000);
    await page.goto(app.origin);
    await page.getByLabel('账号').fill(account.login);
    await page.getByLabel('密码',{exact:true}).fill(account.password);
    await page.getByRole('button',{name:'登录'}).click();
    await page.getByText('已连接',{exact:true}).waitFor();
    return page;
  }));
  const button=(name:string)=>p.getByRole('button',{name,exact:true});
  const field=p.locator('.composer textarea');
  const sent:string[]=[];
  p.on('request',r=>{
    if(r.method()==='POST' && r.url().endsWith('/api/room/messages')) sent.push(r.postDataJSON().body);
  });
  const long='初'.repeat(1999)+'😺不能丢掉后半段';
  const limit='初'.repeat(1998)+'😺';
  await field.focus();
  await p.keyboard.insertText(long);
  assert.equal((await field.inputValue()).length,long.length);
  await field.press('Enter');
  await field.evaluate(el=>el.dispatchEvent(new InputEvent('beforeinput',{
    inputType:'insertParagraph',bubbles:true,cancelable:true
  })));
  assert.equal(await field.inputValue(),long);
  assert.ok(await button('发送').isDisabled());
  assert.match(await p.locator('.composer [role=status]').innerText(),/超出 8/);
  assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await p.setViewportSize({width:720,height:340});
  await p.waitForFunction(()=>Math.abs(document.querySelector('.room')!.clientHeight-340)<2);
  assert.ok(await field.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
  await p.setViewportSize({width:320,height:530});
  assert.deepEqual(sent,[]);
  await field.fill('  '+limit+' \n');
  await field.press('Enter');
  await peer.locator('#msg-1').waitFor();
  assert.deepEqual(sent,[limit]);
  await p.locator('#msg-1 .meta').tap();
  await button('撤回').tap();
  await button('撤回并重新编辑').tap();
  const edit=p.getByLabel('重新编辑消息');
  await edit.fill('');
  await p.keyboard.insertText(long);
  assert.equal(await edit.inputValue(),long);
  assert.ok(await button('作为新消息发送').isDisabled());
  await edit.evaluate(el=>(el as HTMLTextAreaElement).form!.requestSubmit());
  assert.equal(await edit.inputValue(),long);
  await edit.fill('改好再发');
  await button('作为新消息发送').tap();
  await peer.locator('#msg-2').waitFor();
  assert.deepEqual(sent,[limit,'改好再发']);
  await field.focus();
  await p.keyboard.insertText('前'.repeat(2000));
  await button('换行').tap();
  await p.keyboard.insertText('末');
  await field.press('Enter');
  assert.ok((await field.inputValue()).endsWith('\n末'));
  await field.fill('正常回复');
  await button('发送').tap();
  await peer.locator('#msg-3').waitFor();
  assert.deepEqual(sent,[limit,'改好再发','正常回复']);
});

test('含不同换行符的原消息可直接改写，短屏长引用不遮挡提示', {timeout:45000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const mixed='甲\r\n乙\r丙';
  for(const [cookie,body] of [[b,'远方'.repeat(300)],[a,mixed]]){
    assert.equal((await app.call('room/messages',{cookie,method:'POST',
      input:{body,clientMessageId:randomUUID(),replyPolicy:'human-only'}})).status,201);
  }
  const p=await browser.newPage({viewport:{width:320,height:550},isMobile:true,hasTouch:true});
  p.setDefaultTimeout(4000);
  const tap=(name:string)=>p.getByRole('button',{name,exact:true}).tap();
  await p.goto(app.origin);
  await p.getByLabel('账号').fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await tap('登录');
  await p.locator('#msg-2 .meta').tap();
  await tap('撤回');
  await tap('撤回并重新编辑');
  const edit=p.getByLabel('重新编辑消息');
  assert.equal(await edit.inputValue(),'甲\n乙\n丙');
  await tap('作为新消息发送');
  await p.locator('#msg-3').waitFor();
  await p.locator('#msg-1 .meta').tap();
  await tap('引用回复');
  const field=p.locator('.composer textarea');
  await field.fill('尚未通知');
  await field.evaluate(el=>{
    const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!;
    // Force just the interval between DOM mutation and input notification.
    setter.call(el,'长'.repeat(2001)+'末');
    document.querySelector<HTMLButtonElement>('.composer-newline')!.click();
  });
  assert.ok((await field.inputValue()).endsWith('末\n'));
  for(const [width,height] of [[320,225],[720,210],[390,290]]){
    await p.setViewportSize({width,height});
    await p.waitForFunction(h=>Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
    for(const sel of ['.composer-dismiss','.composer-private','.text-issue','.composer textarea','.composer-primary']){
      assert.ok(await p.locator(sel).evaluate(el=>{
        const r=el.getBoundingClientRect();
        return r.top>=0 && r.bottom<=innerHeight && r.right<=innerWidth &&
          el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      }),width+' '+sel);
    }
  }
});

test('引用在发送途中失效，须本人决定且保留原编号、附件与留言范围', {timeout:60000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const peer=await app.login(app.accounts[1]);
  const p=await browser.newPage({viewport:{width:320,height:550},hasTouch:true,isMobile:true});
  const btn=(name:string)=>p.getByRole('button',{name,exact:true});
  const field=p.locator('.composer textarea');
  const history=async()=>((await app.call('room/messages',{cookie:peer})).body as MessagePage).messages;
  p.setDefaultTimeout(4500);
  let drop=false;
  await p.routeWebSocket('**/ws', ws=>{
    const server=ws.connectToServer();
    server.onMessage(data=>{
      if (drop && typeof data==='string' && JSON.parse(data).type==='message') return;
      ws.send(data);
    });
  });
  await p.goto(app.origin);
  await p.getByLabel('账号').fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await btn('登录').tap();
  await p.getByText('对方不在线',{exact:true}).waitFor();
  async function reply(){
    const result=await app.call('room/messages',{cookie:peer,method:'POST',input:{
      clientMessageId:randomUUID(),body:'用于撤回的临时目标',replyPolicy:'human-only'
    }});
    const seq=(result.body as {seq:number}).seq;
    await p.locator('#msg-'+seq+' .meta').tap();
    await btn('引用回复').tap();
    await btn('只给TA留言').tap();
    return seq;
  }
  const sendPhotos=async (...widths:number[])=>{
    const files=await Promise.all(widths.map(async width=>({
      name:width+'.png',mimeType:'image/png',buffer:await sharp({create:{width,height:90,channels:3,background:'#dea172'}}).png().toBuffer()
    })));
    await p.locator('.composer-file').setInputFiles(files);
    await p.getByTestId('send-media').tap();
  };
  let uploads=0;
  await p.route('**/api/room/attachments?kind=image',route=>{uploads++;return route.continue();});
  const posted:{clientMessageId:string;attachmentId?:string;replyPolicy:string;replyToSeq?:number;body?:string}[]=[];
  const statuses:number[]=[];
  let withdraw=0;
  let skipFirst=false;
  let fault='';
  await p.route('**/api/room/messages',async route=>{
    if(route.request().method()!=='POST')return route.continue();
    posted.push(route.request().postDataJSON());
    if(skipFirst)skipFirst=false;
    else if(withdraw){
      const seq=withdraw;withdraw=0;
      assert.equal((await app.call('room/messages/'+seq,{cookie:peer,method:'DELETE'})).status,200);
    }
    const current=fault;fault='';
    if(current==='other')return route.fulfill({status:200,json:(await history()).at(-1)});
    if(current==='offline')return route.abort('internetdisconnected');
    if(current==='html')return route.fulfill({status:400,body:'unavailable'});
    if(current==='attachment')return route.fulfill({status:400,json:{error:'invalid_attachment'}});
    const response=await route.fetch();
    statuses.push(response.status());
    if(current==='ack')return route.abort('connectionreset');
    await route.fulfill({response});
  });
  const retry=btn('发送失败 · 重试');
  const plain=btn('去掉引用发送');
  const done=()=>p.waitForFunction(()=>!document.querySelector('li.pending'));
  await t.test('失效文字切页和退出保护，主动去引用后丢回执仍只存一次',async()=>{
    withdraw=await reply();
    await field.fill('保留原回复');await field.press('Enter');
    await plain.waitFor();
    assert.match(await p.locator('.pending-reply').innerText(),/引用已失效.*只给TA留言/);
    await btn('更多').tap();await btn('退出').tap();await btn('继续聊天').tap();
    assert.equal((await history()).length,1);
    assert.equal(posted.length,1);
    await field.fill('另一份草稿');
    drop=true;fault='ack';
    await plain.evaluate(el=>{(el as HTMLButtonElement).click();(el as HTMLButtonElement).click();});
    await retry.waitFor();drop=false;
    await retry.tap();await done();
    assert.equal(await field.inputValue(),'另一份草稿');
    assert.deepEqual(statuses,[400,201,200]);
    assert.deepEqual(posted[1],posted[2]);
    assert.equal(posted[0].clientMessageId,posted[1].clientMessageId);
    assert.equal(posted[1].replyToSeq,undefined);
    const records=await history();
    assert.equal(records.length,2);
    assert.equal(records[1].body,'保留原回复');
    assert.equal(records[1].replyPolicy,'human-only');
    assert.equal(records[1].replyTo,null);
    await field.fill('');
  });
  await t.test('按批确认，不重复上传，保留下一批的独立选择',async()=>{
    withdraw=await reply();
    await sendPhotos(121,122);
    const sendRest=btn('去掉引用发送剩余 2 张');
    await sendRest.waitFor();
    assert.equal(uploads,1);
    assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await sendPhotos(155);
    await p.locator('#msg-4').waitFor();
    assert.equal(uploads,2);
    await sendRest.tap();await done();
    assert.equal(uploads,3);
    assert.equal(posted[3].attachmentId,posted[5].attachmentId);
    assert.equal(posted[3].clientMessageId,posted[5].clientMessageId);
    const images=(await history()).filter(m=>m.attachment);
    assert.deepEqual(images.map(m=>m.attachment?.width),[155,121,122]);
    assert.deepEqual(images.map(m=>m.replyPolicy),['allow-ai','human-only','human-only']);
    assert.ok(images.every(m=>!m.replyTo));
  });
  await t.test('取消一张不会自动发送剩下的，取消整批不提交',async()=>{
    withdraw=await reply();
    await sendPhotos(141,142,143);
    await btn('去掉引用发送剩余 3 张').waitFor();
    await btn('取消首张').tap();
    await btn('去掉引用发送剩余 2 张').waitFor();
    await btn('取消首张').tap();
    await plain.waitFor();
    await btn('取消').tap();await done();
    assert.equal(uploads,4);
    assert.equal((await history()).length,7);
  });
  await t.test('断网或非 JSON 拒绝不移除有效引用，附件失效才重新上传',async()=>{
    const seq=await reply();fault='offline';
    await sendPhotos(148);
    await retry.waitFor();fault='html';await retry.tap();await retry.waitFor();
    assert.equal(uploads,5);
    fault='attachment';await retry.tap();await retry.waitFor();
    await retry.tap();await done();
    assert.equal(uploads,6);
    const attempts=posted.slice(-4);
    assert.deepEqual(attempts[0],attempts[1]);
    assert.deepEqual(attempts[1],attempts[2]);
    assert.notEqual(attempts[2].attachmentId,attempts[3].attachmentId);
    assert.ok(attempts.every(a=>a.replyToSeq===seq && a.clientMessageId===attempts[0].clientMessageId));
    assert.equal((await history()).at(-1)?.replyTo?.seq,seq);
  });

  await t.test('错配的成功回执不能清掉待发稿或发送后续图片',async()=>{
    const before=(await history()).length;
    fault='other';
    await sendPhotos(173,174);
    await retry.waitFor();
    assert.equal(uploads,7);
    assert.equal((await history()).length,before);
    await retry.tap();await done();
    const recent=(await history()).slice(before);
    assert.deepEqual(recent.map(m=>m.attachment?.width),[173,174]);
    assert.deepEqual(posted.at(-3),posted.at(-2));
    assert.equal(uploads,8);
  });

  await t.test('首张已入库时，只允许为剩余两张去掉引用',async()=>{
    const seq=withdraw=await reply();skipFirst=true;
    const start=posted.length;
    await sendPhotos(210,211,212);
    const rest=btn('去掉引用发送剩余 2 张');
    await rest.waitFor();
    assert.equal(uploads,10);
    assert.equal((await history()).at(-1)?.attachment?.width,210);
    await rest.tap();await done();
    assert.equal(uploads,11);
    assert.deepEqual(posted.slice(start).map(m=>m.replyToSeq),[seq,seq,undefined,undefined]);
    const images=(await history()).slice(-3);
    assert.deepEqual(images.map(m=>m.attachment?.width),[210,211,212]);
    assert.deepEqual(images.map(m=>m.replyTo?.seq),[seq,undefined,undefined]);
    assert.equal(images[0].replyTo?.recalled,true);
    assert.ok(images.every(m=>m.replyPolicy==='human-only'));
  });

  await t.test('九张排队同组显示，小屏无需上翻确认引用失效',async()=>{
    withdraw=await reply();
    await sendPhotos(201,202,203,204,205,206,207,208,209);
    const action=btn('去掉引用发送剩余 9 张');
    await action.waitFor();
    assert.equal(await p.getByRole('img',{name:'排队中的照片',exact:true}).count(),8);
    assert.equal(uploads,12);
    for(const [width,height] of [[320,550],[720,320],[390,730]]){
      await p.setViewportSize({width,height});
      await p.waitForFunction(h=>Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
      await p.waitForFunction(()=>{
        const el=document.querySelector('.pending-reply button')!;
        const r=el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      });
    }
    await action.tap();await done();
    assert.equal(uploads,20);
    assert.deepEqual((await history()).slice(-9).map(m=>m.attachment?.width),[201,202,203,204,205,206,207,208,209]);
  });
  await t.test('先取消再触发旧按钮，不会把文字发出去',async()=>{
    withdraw=await reply();
    await field.fill('取消这条');await field.press('Enter');
    await plain.waitFor();
    const attempts=posted.length;
    await p.locator('.pending-reply').evaluate(el=>{
      const [send,cancel]=el.querySelectorAll('button');
      cancel.click();send.click();
    });
    await done();
    await field.fill('普通消息');await field.press('Enter');await done();
    await p.getByText('普通消息',{exact:true}).waitFor();
    assert.equal(posted.length,attempts+1);
    assert.equal(posted.at(-1)?.body,'普通消息');
    assert.ok(!(await history()).some(m=>m.body==='取消这条'));
  });
});

test('本机提醒始终按最后核对的设备状态显示，丢回执不会反向操作', {timeout:50000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const p=await browser.newPage({viewport:{width:360,height:670},hasTouch:true,isMobile:true});
  p.setDefaultTimeout(3500);
  // Only the browser permission and push subscription are simulated. No provider requests.
  await p.addInitScript(()=>{
    let live:object|null=null;
    const reg={pushManager:{
      getSubscription:async()=>live,
      subscribe:async(options:object)=>live={options,endpoint:'https://web.push.apple.com/test-browser',
        unsubscribe:async()=>{live=null;return true;}},
    }};
    Object.defineProperty(navigator,'serviceWorker',{value:{ready:Promise.resolve(reg),register:async()=>reg,getRegistration:async()=>reg}});
    Object.defineProperty(window,'Notification',{value:{permission:'granted',requestPermission:async()=>'granted'}});
    Object.defineProperty(window,'PushManager',{value:{}});
  });
  const button=(name:string)=>p.getByRole('button',{name,exact:true});
  const on='开启本机新消息提醒',off='关闭本机新消息提醒';
  const serverEnabled=()=>p.evaluate(async()=>(await (await fetch('/api/me/push')).json()).enabled);
  const foreground=()=>p.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));});
  const settle=()=>p.evaluate(()=>new Promise<void>(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r()))));
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button('登录').tap();await button('更多').tap();await button('登录管理').tap();
  await button(on).tap();await button('发一条本机测试通知').waitFor();
  assert.equal(await serverEnabled(),true);
  let hold=false,drop='',blocked=false;
  const before=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),delivered=Promise.withResolvers<void>();
  const writes:string[]=[];
  await p.route('**/api/me/push',async route=>{
    const method=route.request().method();
    if(method==='GET'&&blocked)return route.abort();
    if(method!=='GET')writes.push(method);
    if(method==='GET'&&hold){
      hold=false;
      const response=await route.fetch();
      before.resolve();
      await release.promise;
      await route.fulfill({response}).catch(()=>{});
      delivered.resolve();
    }else if(method===drop){
      drop='';
      assert.equal((await route.fetch()).status(),200);
      await route.abort();
    }else await route.continue();
  });
  await t.test('回前台查到旧状态，关闭后才到，不能恢复关闭按钮',async()=>{
    hold=true;await foreground();await before.promise;
    try{await button(off).tap();await button(on).waitFor();}
    finally{release.resolve();}
    await delivered.promise;await settle();
    assert.equal(await serverEnabled(),false);
    assert.equal(await button(on).isVisible(),true);
  });
  await t.test('开启已经写入但回执丢失，可以直接关闭且未重复订阅',async()=>{
    await foreground();await button(on).waitFor();
    drop='PUT';await button(on).tap();
    await button('发一条本机测试通知').waitFor();
    assert.deepEqual(writes,['DELETE','PUT']);
    assert.equal(await serverEnabled(),true);
  });
  await t.test('关闭已生效但回执丢失，显示开启且不重发',async()=>{
    await foreground();await button(off).waitFor();
    drop='DELETE';await button(off).tap();await button(on).waitFor();
    assert.deepEqual(writes,['DELETE','PUT','DELETE']);
    assert.equal(await serverEnabled(),false);
  });
  await t.test('无法核对时重试只读，不重复授权或反向改动',async()=>{
    await foreground();await button(on).waitFor();blocked=true;drop='PUT';
    await button(on).tap();
    const retry=p.locator('.push-panel button').filter({hasText:'重试'});
    await retry.waitFor();blocked=false;await retry.tap();
    await button('发一条本机测试通知').waitFor();
    assert.deepEqual(writes,['DELETE','PUT','DELETE','PUT']);
    assert.equal(await serverEnabled(),true);
  });
});

test('本机提醒跨页同步与通知权限，迟到的关闭不能取消同一地址的新订阅', {timeout:45000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  for(const locks of [false,true]) await t.test(locks?'有跨页锁':'无跨页锁',async()=>{
    const ctx=await browser.newContext({viewport:{width:390,height:760}});
    try {
      // Two test pages share a synthetic subscription but never contact a provider.
      let live=false,created=0,unsubscribed=0,permissions=0,queries=0;
      let permission='default',invalid=false;
      await ctx.exposeFunction('notificationRequest',()=>{permissions++;return permission;});
      await ctx.exposeFunction('readPush',()=>live);
      await ctx.exposeFunction('addPush',()=>{created++;live=true;});
      await ctx.exposeFunction('removePush',()=>{unsubscribed++;live=false;});
      await ctx.addInitScript(useLocks=>{
        if(!useLocks)Object.defineProperty(navigator,'locks',{value:undefined});
        const host=window as unknown as {notificationRequest():Promise<string>;readPush():Promise<boolean>;
          addPush():Promise<void>;removePush():Promise<void>};
        const sub={endpoint:'https://web.push.apple.com/synthetic-pair',options:{applicationServerKey:new Uint8Array([1,2,3]).buffer},
          unsubscribe:async()=>{await host.removePush();return true;}};
        const reg={pushManager:{getSubscription:async()=>await host.readPush()?sub:null,
          subscribe:async()=>{await host.addPush();return sub;}}};
        Object.defineProperty(navigator,'serviceWorker',{value:{ready:Promise.resolve(reg),register:async()=>reg,getRegistration:async()=>reg}});
        const permission={permission:'default',async requestPermission(){
          return this.permission=await host.notificationRequest();
        }};
        Object.defineProperty(window,'Notification',{value:permission});
        Object.defineProperty(window,'PushManager',{value:{}});
      },locks);
      const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
      const serverWrites:string[]=[];
      await ctx.route('**/api/me/push',async route=>{
        const method=route.request().method();
        if(method==='GET'){
          queries++;
          if(invalid)return route.fulfill({json:{enabled:'false',publicKey:'AQID'}});
          const response=await route.fetch();
          return route.fulfill({response,json:{...await response.json(),publicKey:'AQID'}});
        }
        serverWrites.push(method);
        if(method==='DELETE'){
          const response=await route.fetch();
          entered.resolve();await release.promise;
          return route.fulfill({response});
        }
        await route.continue();
      });
      const a=await ctx.newPage();
      const btn=(p:typeof a,name:string)=>p.getByRole('button',{name,exact:true});
      const on='开启本机新消息提醒',off='关闭本机新消息提醒',testLabel='发一条本机测试通知';
      const open=async(p:typeof a)=>{
        p.setDefaultTimeout(4000);await p.goto(app.origin);
        if(p===a){
          await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
          await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
          await btn(p,'登录').click();
        }
        await btn(p,'更多').click();await btn(p,'登录管理').click();
        await btn(p,on).waitFor();await p.locator('.push-panel button:enabled').first().waitFor();
      };
      await open(a);
      const oldReads=queries;
      await btn(a,on).click();
      await a.getByText(/未获得通知权限/).waitFor();
      assert.equal(permissions,1);assert.equal(created,0);
      assert.equal(queries,oldReads+1);
      permission='granted';await btn(a,on).click();await btn(a,testLabel).waitFor();
      await btn(a,off).click();await entered.promise;
      const b=await ctx.newPage();
      try {
        await open(b);
        await b.evaluate(()=>Object.defineProperty(Notification,'permission',{value:'granted'}));
        await btn(b,on).click();
        if(!locks)await btn(b,testLabel).waitFor();
      } finally {release.resolve();}
      await btn(b,testLabel).waitFor();
      await btn(a,testLabel).waitFor();
      await a.locator('.push-panel button:enabled').first().waitFor();
      assert.equal(live,true);assert.equal(unsubscribed,locks?1:0);assert.equal(created,locks?2:1);
      assert.equal(permissions,2);
      assert.deepEqual(serverWrites,['PUT','DELETE','PUT']);
      // Disabled controls in the other tab must return to an operable state after the read.
      await b.locator('.push-panel button:enabled').first().waitFor();
      invalid=true;
      const foreground=()=>a.evaluate(()=>{document.dispatchEvent(new Event('visibilitychange'));});
      await foreground();await btn(a,'重试读取本机新消息提醒').waitFor();
      invalid=false;await btn(a,'重试读取本机新消息提醒').click();
      await btn(a,testLabel).waitFor();
      assert.equal(serverWrites.length,3);assert.equal(permissions,2);
    }finally{await ctx.close();}
  });
});

test('本机提醒旧关闭请求晚于重新开启才到达，不改变新绑定', {timeout:30000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const ctx=await browser.newContext();
  await ctx.addInitScript(()=>{
    Object.defineProperty(navigator,'locks',{value:undefined});
    const sub={endpoint:'https://web.push.apple.com/synthetic-late',options:{applicationServerKey:new Uint8Array([1,2,3]).buffer},
      unsubscribe:async()=>true};
    const reg={pushManager:{getSubscription:async()=>sub}};
    Object.defineProperty(navigator,'serviceWorker',{value:{ready:Promise.resolve(reg),register:async()=>reg,getRegistration:async()=>reg}});
    Object.defineProperty(window,'Notification',{value:{permission:'granted'}});
    Object.defineProperty(window,'PushManager',{value:{}});
  });
  const a=await ctx.newPage(),b=await ctx.newPage();
  const click=(p:typeof a,name:string)=>p.getByRole('button',{name,exact:true}).click();
  const probe=(p:typeof a)=>p.getByRole('button',{name:'发一条本机测试通知'}).waitFor();
  const on='开启本机新消息提醒',off='关闭本机新消息提醒';
  await ctx.route('**/api/me/push',async route=>{
    if(route.request().method()!=='GET')return route.continue();
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),publicKey:'AQID'}});
  });
  for(const page of [a,b]){
    page.setDefaultTimeout(4000);
    await page.goto(app.origin);
    if(page===a){
      await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
      await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
      await click(page,'登录');
    }
    await click(page,'更多');await click(page,'登录管理');
    if(page===a)await click(page,on);
    await probe(page);
  }
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),result=Promise.withResolvers<number>();
  await a.route('**/api/me/push',async route=>{
    if(route.request().method()!=='DELETE')return route.fallback();
    entered.resolve();await release.promise;
    const res=await route.fetch();
    await route.fulfill({response:res});result.resolve(res.status());
  });
  await click(a,off);await entered.promise;
  try {
    await click(b,off);await click(b,on);await probe(b);
  } finally { release.resolve(); }
  const status=await result.promise;
  assert.equal(await b.evaluate(async()=>(await (await fetch('/api/me/push')).json()).enabled),true);
  assert.equal(status,409);
  await a.getByText(/提醒设置已变化/).waitFor();
  await probe(a);await probe(b);
});

test('文字放大时仍能看到草稿、插入换行并发送，搜索里的通话记录保持清晰', {timeout:45000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[1]);
  const sent=await app.call('room/messages',{cookie,method:'POST',input:{
    body:'合成晚风',clientMessageId:randomUUID(),replyPolicy:'human-only',
  }});
  assert.equal(sent.status,201);
  const call=await app.store().appendCallEvent({
    callerId:'a',callId:randomUUID(),media:'video',outcome:'answered',durationMs:7210000,
  });
  assert.ok(call);
  const browser=await launch();
  t.after(()=>browser.close());
  const p=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:740}});
  p.setDefaultTimeout(5500);
  const button=(name:string)=>p.getByRole('button',{name,exact:true});
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button('登录').tap();
  const input=p.getByLabel('消息',{exact:true});
  const row=p.locator('#msg-'+call.seq);
  await row.waitFor();
  const issues:string[]=[];
  await input.fill('晚风');
  await button('更多').tap();
  await button('搜索聊天记录').tap();
  await p.getByRole('searchbox').fill('合成晚风');
  await p.locator('.nf-lib-result-main').filter({hasText:'合成晚风'}).first().tap();
  await p.locator('.timeline-context .call-event').waitFor();
  if(!await row.evaluate(el=>!el.querySelector('button') && getComputedStyle(el.firstElementChild!).opacity==='1'))
    issues.push('只读通话仍显示为不可用的按钮');
  await p.evaluate(()=>document.documentElement.style.fontSize='200%');
  const jump=button('回到最新消息');
  await row.evaluate(r=>{
    const list=r.closest('.timeline')!;
    const stamp=r.querySelector('time')!.getBoundingClientRect();
    list.scrollTop+=stamp.bottom-list.getBoundingClientRect().bottom+24;
  });
  const clear=await row.evaluate(r=>{
    const time=r.querySelector('time')!.getBoundingClientRect();
    const jump=document.querySelector('.jump')!.getBoundingClientRect();
    const view=r.closest('.timeline')!.getBoundingClientRect();
    return (jump.bottom<=view.top || jump.top>=view.bottom) && (jump.bottom<=time.top || jump.top>=time.bottom || jump.left>=time.right || jump.right<=time.left);
  });
  if(!clear)issues.push('回到最新遮挡历史通话时间');
  await p.evaluate(()=>document.documentElement.style.fontSize='100%');
  await jump.tap();
  await p.locator('.timeline-context').waitFor({state:'detached'});
  assert.ok(await row.locator('button').isEnabled());
  await p.locator('.bubble.text p').first().tap();
  await button('引用回复').tap();
  await button('只给TA留言').waitFor();
  const long='晚风吹过树梢'.repeat(8)+'终';
  await input.fill(long);
  const frames=()=>p.evaluate(()=>new Promise<void>(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))));
  await frames();
  for(const [width,height,percent] of [[320,225,200],[320,225,150],[320,280,200],[320,740,150],[320,740,200],[320,360,200],[390,360,200],[430,825,175],
    [360,280,150],[720,310,200],[320,740,200],[320,320,150],[320,740,100]]){
    await p.setViewportSize({width,height});
    await p.evaluate(z=>document.documentElement.style.fontSize=z+'%',percent);
    await p.waitForFunction(h=>Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
    await frames();
    const report=await input.evaluate((el,percent)=>{
      const fail:string[]=[];
      const cs=getComputedStyle(el);
      const font=parseFloat(cs.fontSize);
      const available=el.clientWidth-parseFloat(cs.paddingLeft)-parseFloat(cs.paddingRight);
      if(font<16*percent/100-.1 || available<font*3)fail.push('可写宽度 '+available.toFixed(1)+'，字号 '+font);
      if(el instanceof HTMLTextAreaElement && (el.selectionStart!==el.value.length ||
        el.scrollHeight-el.clientHeight-el.scrollTop>2))fail.push('末行不在视口');
      const composer=el.closest('.composer')!;
      if(composer.scrollWidth>composer.clientWidth+1)fail.push('输入栏横向溢出');
      for(const c of composer.querySelectorAll('textarea,.composer-row button,.composer-dismiss')){
        const r=c.getBoundingClientRect();
        if(r.left<0||r.right>innerWidth+1||r.bottom>innerHeight+1||r.top<0||
          !c.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)))
          fail.push('无法点击 '+c.getAttribute('aria-label'));
      }
      return fail;
    },percent);
    if(report.length)issues.push([width,height,percent,report.join('、')].join('/'));
  }
  await input.evaluate(el=>{
    if(el instanceof HTMLTextAreaElement){el.setSelectionRange(2,2);el.scrollTop=0;}
  });
  await p.evaluate(()=>document.documentElement.style.fontSize='150%');
  await frames();
  assert.deepEqual(await input.evaluate(el=>el instanceof HTMLTextAreaElement&&[el.selectionStart,el.scrollTop]),[2,0]);
  assert.deepEqual(issues,[]);
  await input.fill('夜'.repeat(2001));
  await p.setViewportSize({width:320,height:300});
  await p.evaluate(()=>document.documentElement.style.fontSize='200%');
  await p.waitForFunction(()=>document.querySelector('.room')!.clientHeight===300);
  await frames();
  assert.ok(await button('发送').isDisabled());
  await input.press('Enter');
  assert.equal(await input.inputValue(),'夜'.repeat(2001));
  await p.setViewportSize({width:320,height:740});
  await p.evaluate(()=>document.documentElement.style.fontSize='150%');
  await input.fill('晚风');
  await button('表情').tap();
  await p.locator('.composer-emoji-grid button').first().tap();
  assert.equal(await input.inputValue(),'晚风😊');
  await input.fill('晚风');
  await button('换行').tap();
  assert.equal(await input.inputValue(),'晚风\n');
  await p.keyboard.insertText('吹过树梢');
  await button('发送').tap();
  await p.locator('.timeline li[id] .bubble.text p').getByText('晚风 吹过树梢',{exact:true}).waitFor();
  assert.equal(await input.inputValue(),'');
  const data=(await app.call('room/messages',{cookie})).body as MessagePage;
  assert.equal(data.messages.filter(m=>m.body==='晚风\n吹过树梢').length,1);
});

for (const action of ['取消录音', '发送照片'] as const) {
  test(action + '后原地连点不发送已有文字，稍后可单独发送', {timeout:30000}, async t => {
    const app = await boot({assets:await loadAssets()});
    t.after(()=>app.cleanup());
    const browser = await launch({media:true});
    t.after(()=>browser.close());
    const context = await browser.newContext({
      isMobile:true,hasTouch:true,viewport:{width:390,height:844},permissions:['microphone']
    });
    const page = await context.newPage();
    page.setDefaultTimeout(6500);
    await page.goto(app.origin);
    await page.getByLabel('账号').fill(app.accounts[0].login);
    await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
    await page.getByRole('button',{name:'登录'}).click();
    await page.getByText('对方不在线',{exact:true}).waitFor();
    const field = page.locator('.composer textarea');
    const draft = '还在修改的草稿';
    await field.fill(draft);
    let textPosts = 0;
    page.on('request',req=>{
      if(req.method()==='POST' && new URL(req.url()).pathname==='/api/room/messages' &&
        req.postData()?.includes(draft)) textPosts++;
    });
    let target: Locator;
    if (action==='取消录音') {
      await page.getByTestId('record').tap();
      await page.getByText('正在录音',{exact:true}).waitFor();
      target = page.getByRole('button',{name:'取消录音'});
    } else {
      const image = await sharp({create:{width:64,height:48,channels:3,background:'#ffeedd'}}).png().toBuffer();
      await page.locator('.composer-file[accept*="image"]').setInputFiles({name:'sample.png',mimeType:'image/png',buffer:image});
      target = page.getByTestId('send-media');
    }
    const box = await target.boundingBox();
    assert.ok(box);
    await target.tap();
    await field.waitFor();
    await page.waitForTimeout(90);
    await page.touchscreen.tap(box.x+box.width/2, box.y+box.height/2);
    await page.waitForTimeout(180);
    assert.equal(textPosts,0);
    assert.equal(await field.inputValue(),draft);
    if (action==='发送照片') await page.getByAltText('图片消息',{exact:true}).waitFor();
    const send = page.getByRole('button',{name:'发送',exact:true});
    await page.locator('.composer-row .composer-primary:enabled').waitFor();
    await send.tap();
    await page.locator(action==='取消录音' ? '#msg-1 p' : '#msg-2 p').filter({hasText:draft}).waitFor();
    assert.equal(textPosts,1);
  });
}
