import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { boot, type Account } from '../helpers.ts';
import { chromeExecutable } from './browser.ts';

async function login(page: Page, account: Account) {
  await page.getByLabel('账号', { exact: true }).fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.locator('.timeline').waitFor();
}

test('记住设备后彻底关闭并重启浏览器可直接聊天，撤销或退出后不再恢复', { timeout: 90000 }, async t => {
  const server = await boot({ assets: await loadAssets() });
  const open = (profile: string) => chromium.launchPersistentContext(join(server.dir, profile), {
    headless: true, executablePath: chromeExecutable(), args: ['--no-sandbox'], viewport: {width: 390, height: 844},
  });
  const contexts = new Set<BrowserContext>();
  t.after(async () => {
    try { for (const context of contexts) await context.close(); }
    finally { await server.cleanup(); }
  });
  async function visit(profile: string) {
    const context = await open(profile);
    contexts.add(context);
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(server.origin);
    return page;
  }
  async function stop(p: Page) {
    await p.context().close();
    contexts.delete(p.context());
  }
  const start = await visit('owner');
  const touchIcon = start.locator('link[rel="apple-touch-icon"]');
  assert.equal(await touchIcon.getAttribute('sizes'), '180x180');
  assert.equal(await touchIcon.getAttribute('href'), '/apple-touch-icon.png');
  const icons = await start.evaluate(async () => {
    const manifest = await (await fetch('/manifest.webmanifest')).json();
    const paths = ['/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/favicon.png',
      ...manifest.icons.map((entry: {src: string}) => entry.src)];
    return Promise.all(paths.map(async path => {
      const image = new Image();
      image.src = path;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    }));
  });
  assert.deepEqual(icons, [180, 180, 48, 192, 512].map(size => [size, size]));
  assert.ok(await start.getByRole('checkbox').isChecked());
  if (process.env.NF_SHOTS) {
    await start.screenshot({path: join(process.env.NF_SHOTS, 'remember.png')});
  }
  await login(start, server.accounts[0]);
  await stop(start);
  const primary = await visit('owner');
  await primary.locator('.timeline').waitFor();
  assert.equal(await primary.locator('input[type="password"]').count(), 0);
  const secondary = await visit('other');
  await login(secondary, server.accounts[0]);
  const button = (name: string) => primary.getByRole('button', {name, exact: true});
  await button('更多').click();
  await button('登录管理').click();
  await primary.getByText('已记住这台设备', {exact: true}).waitFor();
  if (process.env.NF_SHOTS) {
    await primary.screenshot({path: join(process.env.NF_SHOTS, 'devices.png')});
  }
  await button('退出其他设备').click();
  await button('确认退出其他设备').click();
  await secondary.getByRole('checkbox').waitFor();
  await stop(secondary);
  const revoked = await visit('other');
  await revoked.getByRole('checkbox').waitFor();
  await stop(revoked);
  await button('关闭').click();
  await button('更多').click();
  await button('退出').click();
  await primary.getByRole('checkbox').waitFor();
  await stop(primary);
  const final = await visit('owner');
  await final.getByRole('checkbox').uncheck();
  await login(final, server.accounts[0]);
  await stop(final);
  const temporary = await visit('owner');
  await temporary.getByRole('checkbox').waitFor();
  await stop(temporary);
});

test('同浏览器另一标签切换身份后，断线旧页返回登录且不带出草稿', { timeout:30000 }, async t=>{
  const server = await boot({assets:await loadAssets()});
  t.after(server.cleanup);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable(),args:['--no-sandbox']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const old=await context.newPage();
  old.setDefaultTimeout(5000);
  await old.addInitScript(()=>{
    const sockets:WebSocket[]=[];
    window.WebSocket=class extends WebSocket {
      constructor(url:string|URL,protocols?:string|string[]) { super(url,protocols); sockets.push(this); }
    };
    document.addEventListener('drop-test',()=>sockets.at(-1)?.close());
  });
  await old.goto(server.origin);
  await login(old,server.accounts[0]);
  await old.getByText('对方不在线',{exact:true}).waitFor();
  await old.getByLabel('消息',{exact:true}).fill('旧页的合成草稿');
  const second=await context.newPage();
  await second.goto(server.origin);
  await second.locator('.timeline').waitFor();
  let hold=true;
  await old.route('**/api/room',route=>hold?route.abort():route.continue());
  await old.evaluate(()=>document.dispatchEvent(new Event('drop-test')));
  await old.waitForFunction(()=>document.querySelector('.lamp-switch')?.matches(':disabled'));
  // The other tab replaces the cookie while the old socket is gone.
  const status=await second.evaluate(async account=>(await fetch('/api/session',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...account,remember:true})
  })).status,server.accounts[1]);
  assert.equal(status,200);
  hold=false;
  await old.evaluate(()=>window.dispatchEvent(new Event('online')));
  await old.getByLabel('账号',{exact:true}).waitFor();
  assert.equal(await old.locator('.room').count(),0);
  await second.reload();
  await second.locator('.timeline').waitFor();
  assert.equal(await second.getByLabel('消息',{exact:true}).inputValue(),'');
  assert.deepEqual((await server.store().history(null,null)).messages,[]);
});

test('保留旧连接时，换号后的发送被拒绝，迟到的照片回执不能接续发送', {timeout:30000},async t=>{
  const server=await boot({assets:await loadAssets()});
  t.after(server.cleanup);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable(),args:['--no-sandbox']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const old=await context.newPage();
  old.setDefaultTimeout(5500);
  await old.goto(server.origin);
  await login(old,server.accounts[0]);
  await old.getByText('对方不在线',{exact:true}).waitFor();
  const started=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  let submits=0;
  await old.route('**/api/room/attachments?kind=image',async route=>{
    assert.equal(route.request().headers()['x-nf-member'],'a');
    const response=await route.fetch();
    assert.equal(response.status(),201);
    started.resolve();
    await release.promise;
    await route.fulfill({response});
  });
  old.on('request',r=>{
    if(r.url().endsWith('/api/room/messages') && r.method()==='POST') submits++;
  });
  await old.locator('.composer-file').setInputFiles('apps/web/public/icon-192.png');
  await old.getByTestId('send-media').click();
  await started.promise;
  // Simulate cookie replacement without the old socket receiving logout.
  await context.clearCookies();
  const changed=await context.request.post(server.origin+'/api/session',{
    headers:{Origin:server.origin},data:server.accounts[1],
  });
  assert.equal(changed.status(),200);
  const response=old.waitForResponse(r=>r.url().endsWith('/api/room/messages')&&r.request().method()==='POST');
  const field=old.getByLabel('消息',{exact:true});
  await field.fill('合成换号后的尝试');
  await field.press('Enter');
  assert.equal((await response).status(),401);
  await old.getByLabel('账号',{exact:true}).waitFor();
  const delayed=old.waitForResponse('**/api/room/attachments?kind=image');
  release.resolve();
  await (await delayed).finished();
  await login(old,server.accounts[1]);
  await old.getByText('对方不在线',{exact:true}).waitFor();
  assert.equal(await field.inputValue(),'');
  assert.equal(submits,1);
  assert.deepEqual((await server.store().history(null,null)).messages,[]);
});

test('首次登录与读取房间之间发生换号，旧页不打开另一身份', {timeout:25000},async t=>{
  const server=await boot({assets:await loadAssets()});
  t.after(server.cleanup);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable(),args:['--no-sandbox']});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  const page=await context.newPage();
  page.setDefaultTimeout(4500);
  await page.goto(server.origin);
  const status=Promise.withResolvers<number>();
  await page.route('**/api/room',async route=>{
    assert.equal(route.request().headers()['x-nf-member'],'a');
    const switched=await context.request.post(server.origin+'/api/session',{
      headers:{Origin:server.origin},data:server.accounts[1],
    });
    assert.equal(switched.status(),200);
    const response=await route.fetch();
    status.resolve(response.status());
    await route.fulfill({response});
  });
  await page.getByLabel('账号',{exact:true}).fill(server.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(server.accounts[0].password);
  await page.getByRole('button',{name:'登录',exact:true}).click();
  assert.equal(await status.promise,401);
  await page.getByRole('alert').waitFor();
  assert.equal(await page.locator('.room').count(),0);
});

test('退出后再次登录，重载时也要校验目标身份并清除一次性提示',{timeout:20000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable(),args:['--no-sandbox']});
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:844}});
  const page=await context.newPage();
  page.setDefaultTimeout(6000);
  await page.goto(app.origin);
  await login(page,app.accounts[0]);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await button('更多').click();
  await button('退出').click();
  await page.getByLabel('账号',{exact:true}).waitFor();
  await page.route('**/api/session/resume',async route=>{
    assert.equal(route.request().headers()['x-nf-member'],'b');
    const changed=await context.request.post(app.origin+'/api/session',{
      headers:{Origin:app.origin},data:app.accounts[0],
    });
    assert.equal(changed.status(),200);
    await route.continue();
  });
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[1].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[1].password);
  const renewed=page.waitForResponse('**/api/session/resume');
  await button('登录').click();
  assert.equal((await renewed).status(),401);
  await page.getByLabel('账号',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>sessionStorage.getItem('nf-next-member')),null);
  assert.equal(await page.locator('.room').count(),0);
});

test('同浏览器另一标签正在续期时，登录等待 Cookie 写入完成',{timeout:20000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await chromium.launch({headless:true,executablePath:chromeExecutable(),args:['--no-sandbox']});
  t.after(()=>browser.close());
  const context=await browser.newContext();
  const signing=await context.newPage();
  signing.setDefaultTimeout(5000);
  await signing.goto(app.origin);
  await signing.getByLabel('账号',{exact:true}).fill(app.accounts[1].login);
  await signing.getByLabel('密码',{exact:true}).fill(app.accounts[1].password);
  const original=await context.request.post(app.origin+'/api/session',{headers:{Origin:app.origin},data:app.accounts[0]});
  assert.equal(original.status(),200);
  const renewing=await context.newPage();
  const hold=Promise.withResolvers<void>(), waiting=Promise.withResolvers<void>();
  t.after(()=>hold.resolve());
  await renewing.route('**/api/session/resume',async route=>{
    const response=await route.fetch();
    assert.equal(response.status(),200);
    waiting.resolve();
    await hold.promise;
    await route.fulfill({response});
  });
  await renewing.goto(app.origin);
  await waiting.promise;
  let sent=0;
  signing.on('request',r=>{if(r.url().endsWith('/api/session')) sent++;});
  await signing.getByRole('button',{name:'登录',exact:true}).click();
  await signing.waitForFunction(async()=> (await navigator.locks.query()).pending?.some(l=>l.name==='nf-session-cookie'));
  assert.equal(sent,0);
  hold.resolve();
  await signing.locator('.timeline').waitFor();
  assert.equal(sent,1);
  assert.equal(await signing.evaluate(async()=>(await (await fetch('/api/room')).json()).me.id),'b');
});
