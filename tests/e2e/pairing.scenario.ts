import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from 'vite';
import type { Page } from 'playwright-core';
import { startChat } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { MediaStore } from '../../apps/server/media.ts';
import { openStore } from '../../apps/server/store.ts';
import { launch } from './browser.ts';

test('手机登录：旧设备设共同密码、换机重复登录、双方修改和临时设备保护', {timeout: 80000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nanfeng-pairing-'));
  const cleanup: Array<() => Promise<unknown>> = [() => rm(dir, {recursive: true, force: true})];
  t.after(async () => {
    const errors: unknown[] = [];
    for (const close of cleanup.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, '登录测试资源释放失败');
  });
  await build({root: 'apps/web', logLevel: 'error', define: {'import.meta.env.VITE_SHARED_LOGIN': '"1"'},
    build: {outDir: join(dir, 'dist')}});
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost'], {stdio: 'ignore'});
  const store = await openStore();
  cleanup.push(() => store.close());
  await store.seedDemo();
  const app = await startChat(store, new MediaStore(join(dir, 'media')),
    await loadAssets(pathToFileURL(join(dir, 'dist') + '/')), {
      https: {port: 0, cert: await readFile(cert), key: await readFile(key)},
      cloud: {host:'127.0.0.1'},
    });
  cleanup.push(() => app.close());
  const browser = await launch();
  cleanup.push(() => browser.close());
  const button = (p: Page, name: string) => p.getByRole('button',{name,exact:true});
  const headers = { Origin:app.origin };
  const endpoint=app.origin+'/api/session/login-settings';
  async function phone(width:number,owner?:'a'|'b') {
    const context=await browser.newContext({viewport:{width,height:760}, ignoreHTTPSErrors:true,isMobile:true,hasTouch:true});
    if (owner) {
      const previous=await store.pair(owner,true);
      await context.addCookies([{name:'__Host-nanfeng_session',value:previous.token,secure:true,httpOnly:true,
        sameSite:'Strict',url:app.origin+'/'}]);
    }
    const page=await context.newPage();
    page.setDefaultTimeout(5500);
    await page.goto(app.origin);
    await page.locator(owner?'.timeline':'input[name=login]').waitFor();
    return page;
  }
  async function panel(p:Page) {
    await button(p,'更多').click();
    await button(p,'登录管理').click();
    await p.locator('.shared-login').waitFor();
  }
  async function enter(p:Page,name:string,password:string,wrong=false) {
    await p.getByLabel('昵称缩写',{exact:true}).fill(name);
    await p.getByLabel('密码',{exact:true}).fill(password);
    assert.equal(await p.getByPlaceholder('密码',{exact:true}).count(),1);
    assert.doesNotMatch(await p.locator('body').innerText(),/共同密码|配对码/);
    await button(p,'进入小窗').click();
    if (wrong) await p.getByRole('alert').waitFor();
    else await p.locator('.timeline').waitFor();
  }
  const a=await phone(390,'a');
  const b=await phone(320);
  await store.pair('b',true);
  const password=crypto.randomUUID(), changed=crypto.randomUUID();
  assert.equal((await b.request.put(endpoint,{headers,data:{}})).status(),401);
  assert.equal((await a.request.put(endpoint,{headers:{Origin:'https://elsewhere.invalid'},data:{}})).status(),403);
  assert.equal((await a.request.get(app.origin+'/api/session/pairing')).status(),404);
  assert.equal(await b.getByText(/配对码/).count(),0);
  await panel(a);
  await a.locator('input[name=password]').waitFor();
  if(process.env.NF_SHOTS) {
    await a.screenshot({path:join(process.env.NF_SHOTS,'setup.png')});
    await b.screenshot({path:join(process.env.NF_SHOTS,'login-bb.png')});
  }
  async function save(p:Page,pass:string) {
    await p.locator('input[name=password]').fill(pass);
    await p.locator('input[name=confirm]').fill(pass);
    await button(p,'保存登录设置').click();
    await p.getByText(/已保存。现在可以用/).waitFor();
  }
  await save(a,password);
  assert.deepEqual(await (await a.request.get(endpoint)).json(),{a:'AA',b:'BB',revision:1});
  await enter(b,'bb',password);
  assert.equal((await (await b.request.get(app.origin+'/api/room')).json()).me.id,'b');
  const other=await phone(390);
  await enter(other,'BB',password);
  await panel(b);
  await button(b,'修改缩写或密码').click();
  await b.locator('input[name=current]').fill(password);
  assert.ok(await b.locator('.sheet section').evaluate(e=>e.scrollWidth <= e.clientWidth+1));
  await save(b,changed);
  const temp=await phone(375);
  await enter(temp,'AA',password,true);
  await temp.getByRole('checkbox').uncheck();
  await enter(temp,'aa',changed);
  assert.equal((await temp.request.get(endpoint)).status(),403);
  assert.equal((await a.request.get(endpoint)).status(),200);
  assert.equal((await other.request.get(endpoint)).status(),200);
});
