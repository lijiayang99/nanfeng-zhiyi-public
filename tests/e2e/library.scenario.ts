import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { Page, WebSocketRoute } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import type { Message } from '../../packages/contracts/chat.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

async function visit(page: Page, title: string, compact: boolean) {
  if (compact) await page.getByRole('button', { name: ['双人相册','两个人的时光簿'].includes(title)?'打开我们':'更多', exact: true }).click();
  await page.getByRole('button', { name: new RegExp('^' + title) }).first().click();
}

async function startRemoval(page:Page) {
  const grid = page.locator('.nf-lib-images');
  assert.equal(await grid.getByRole('button',{name:/移除照片|从相册移除/}).count(),0);
  await grid.getByRole('button',{name:/打开图片/}).first().click();
  const viewer = page.getByRole('dialog',{name:'图片大图'});
  const photo = await viewer.getByRole('img').getAttribute('src');
  await viewer.getByRole('button',{name:'从相册移除',exact:true}).click();
  assert.equal(await page.getByRole('img',{name:'准备移除的照片'}).getAttribute('src'),photo);
}

test('portrait and desktop library use Beijing dates and album uploader filters', { timeout: 45_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(account => app.login(account)));
  const image = await readFile('apps/web/art/dusk.webp');
  async function send(cookie: string, input: { body: string } | { attachmentId: string }) {
    const response = await app.call('room/messages', {
      cookie, method: 'POST', input: { clientMessageId: crypto.randomUUID(), replyPolicy: 'human-only', ...input },
    });
    assert.equal(response.status, 201);
    return (response.body as Message).seq;
  }
  async function sendImage(cookie: string) {
    const upload = await app.call('room/attachments?kind=image', { cookie, method: 'POST', raw: image, contentType: 'image/webp' });
    assert.equal(upload.status, 201);
    return send(cookie, { attachmentId: (upload.body as { attachment: { id: string } }).attachment.id });
  }

  const before = await send(a, { body: '青山月底记录' });
  const after = await send(b, { body: '青山月初记录' });
  const firstPhoto = await sendImage(a);
  const secondPhoto = await sendImage(b);
  assert.deepEqual((await app.call('room/album',{cookie:a})).body,{photos:[],more:false});
  const albumIds = [crypto.randomUUID(),crypto.randomUUID()];
  for (const [index,cookie] of [a,b].entries()) {
    assert.equal((await app.call('room/album/'+albumIds[index],{
      cookie,method:'PUT',raw:image,contentType:'image/webp',
    })).status,201);
  }
  await app.restart({ beforeOpen: async () => {
    const db = new PGlite(app.dbPath);
    try {
      for (const [seq, stamp] of [[before, '2025-01-31T15:59:59Z'], [after, '2025-01-31T16:00:00Z'],
        [firstPhoto, '2025-01-31T15:50:00Z'], [secondPhoto, '2025-01-31T16:15:00Z']]) {
        await db.query('UPDATE messages SET created_at=$2 WHERE seq=$1', [seq, stamp]);
      }
      await db.query('UPDATE album_photos SET created_at=$2 WHERE id=$1',[albumIds[0],'2025-01-31T15:50:00Z']);
      await db.query('UPDATE album_photos SET created_at=$2 WHERE id=$1',[albumIds[1],'2025-01-31T16:15:00Z']);
    } finally {
      await db.close();
    }
  }});

  const browser = await launch();
  t.after(() => browser.close());
  for (const [width, height] of [[390, 844], [1320, 850]]) {
    const compact = width < 860;
    const page = await browser.newPage({ viewport: { width, height }, timezoneId: 'America/Los_Angeles' });
    page.setDefaultTimeout(6000);
    await page.goto(app.origin);
    await page.getByLabel('账号', { exact: true }).fill(app.accounts[0].login);
    await page.getByLabel('密码', { exact: true }).fill(app.accounts[0].password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.locator('.timeline').waitFor();
    await visit(page, '搜索聊天记录', compact);
    const search = page.locator('.nf-lib-search');
    const date = search.getByLabel('日期', { exact: true });
    await date.fill('2025-02-30');
    await search.getByText('请输入有效的年份、年月或日期。').waitFor();
    await date.fill('2025-02');
    await search.getByLabel('开始时间').fill('00:00');
    await search.getByLabel('结束时间').fill('00:00');
    await search.getByLabel('发送者').selectOption('b');
    await search.getByLabel('消息类型').selectOption('text');
    await search.getByRole('searchbox').fill('青山');

    const result = search.locator('.results button').filter({ hasText: '青山月初记录' });
    await result.waitFor();
    assert.equal(await search.locator('.results button').count(), 1);
    assert.match(await result.innerText(), /2025-02-01 00:00/);
    await result.click();
    await page.locator('#msg-' + after + '.highlight').waitFor();

    await visit(page, '双人相册', compact);
    const album = page.locator('.nf-lib-images');
    await album.getByRole('heading', { name: '2025 年 2 月' }).waitFor();
    await album.getByRole('heading', { name: '2025 年 1 月' }).waitFor();
    await album.getByLabel('上传者').selectOption('b');
    const peerPhoto = album.getByRole('button', { name: /打开图片 小白.*2025-02-01 00:15/ });
    await peerPhoto.waitFor();
    assert.equal(await album.locator('.album-grid .nf-lib-photo').count(), 1);
    await peerPhoto.click();
    await page.locator('.image-viewer').waitFor();
    await page.getByRole('button', { name: '关闭大图', exact: true }).click();
    await peerPhoto.waitFor();
    assert.equal(await album.getByLabel('上传者').inputValue(),'b');
    await page.getByRole('button',{name:'关闭',exact:true}).click();
    await page.getByLabel('消息',{exact:true}).fill('草稿保留');
    await visit(page,'两个人的时光簿',compact);
    await page.getByRole('button',{name:'共同回忆',exact:true}).click();
    await page.getByRole('button',{name:'写下回忆'}).click();
    await page.getByLabel('标题').fill('未保存的标题');
    if(!compact) {
      page.once('dialog',d=>d.dismiss());
      await page.locator('.sidebar').getByRole('button',{name:/搜索聊天/}).click();
      assert.equal(await page.getByLabel('标题').inputValue(),'未保存的标题');
    }
    await page.getByRole('button',{name:'从双人相册选图'}).click();
    await page.getByRole('button',{name:'取消选图'}).click();
    assert.equal(await page.getByLabel('标题').inputValue(),'未保存的标题');
    page.once('dialog',d=>d.accept());
    await page.getByRole('button',{name:'取消',exact:true}).click();
    await page.getByRole('button',{name:'关闭',exact:true}).click();
    assert.equal(await page.getByLabel('消息',{exact:true}).inputValue(),'草稿保留');
    await page.close();
  }
});

test('共享相册预览、丢失响应后重试、配图及跨设备移除', { timeout: 45_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const [mobile,desktop] = await Promise.all([[390,844],[1320,850]].map(async ([width,height], i) => {
    const page = await browser.newPage({ viewport: {width,height} });
    page.setDefaultTimeout(6000);
    await page.goto(app.origin);
    await page.getByLabel('账号',{exact:true}).fill(app.accounts[i].login);
    await page.getByLabel('密码',{exact:true}).fill(app.accounts[i].password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.locator('.timeline').waitFor();
    await visit(page,'双人相册',i===0);
    await page.getByText('相册还没有照片。').waitFor();
    return page;
  }));
  // A lost acknowledgement and unavailable lookup still permit same-ID replay.
  await mobile.route('**/api/room/album/active',route=>route.abort(),{times:2});
  let submitted = false;
  await mobile.route(/\/api\/room\/album\/[0-9a-f-]+$/,async route => {
    if (route.request().method()!=='PUT' || submitted) return route.continue();
    submitted = true;
    const response = await route.fetch();
    assert.equal(response.status(),201);
    await route.abort('failed');
  });
  await mobile.getByLabel('选取相册照片').setInputFiles('apps/web/art/dusk.webp');
  await mobile.getByRole('region',{name:'上传预览'}).getByRole('img',{name:'待上传照片'}).waitFor();
  assert.deepEqual(await app.store().albumPage(),{photos:[],more:false});
  await mobile.getByRole('button',{name:'返回',exact:true}).click();
  await mobile.getByRole('button',{name:'留在相册',exact:true}).click();
  await mobile.getByRole('button',{name:'确认上传',exact:true}).click();
  await desktop.getByRole('button',{name:/打开图片/}).waitFor();
  await mobile.getByRole('button',{name:'重试上传',exact:true}).click();
  await mobile.getByRole('region',{name:'上传预览'}).waitFor({state:'hidden'});
  assert.equal((await app.store().albumPage()).photos.length,1);
  assert.deepEqual((await app.store().history(null,null)).messages,[]);
  await mobile.getByRole('button',{name:'选择照片',exact:true}).click();
  await mobile.getByRole('button',{name:/选择图片/}).click();
  await mobile.getByRole('button',{name:'写回忆',exact:true}).click();
  await mobile.getByLabel('标题').fill('合成相册配图');
  await mobile.getByRole('button',{name:'保存回忆',exact:true}).click();
  await mobile.locator('.story-open').filter({hasText:'合成相册配图'}).click();
  await mobile.getByRole('button',{name:/查看配图/}).getByRole('img').waitFor();

  await startRemoval(desktop);
  await desktop.getByRole('img',{name:'准备移除的照片'}).waitFor();
  await desktop.getByRole('region',{name:'确认移除照片'}).getByRole('button',{name:'取消',exact:true}).click();
  await desktop.getByRole('button',{name:/打开图片/}).waitFor();
  await startRemoval(desktop);
  await desktop.getByRole('button',{name:'确认移除',exact:true}).click();
  await desktop.getByText('相册还没有照片。').waitFor();
  await mobile.getByRole('button',{name:/查看配图/}).click();
  await mobile.locator('.image-viewer img').waitFor();
  assert.equal(await mobile.getByRole('button',{name:'从相册移除'}).count(),0);
  assert.ok(await mobile.locator('.image-viewer img').evaluate((img:HTMLImageElement)=>img.complete&&img.naturalWidth>0));
  await mobile.getByRole('button',{name:'关闭大图',exact:true}).click();
  await mobile.getByRole('button',{name:'返回时间轴',exact:true}).click();
  await mobile.getByRole('button',{name:'返回',exact:true}).click();
  await mobile.getByText('相册还没有照片。').waitFor();
  assert.deepEqual((await app.store().history(null,null)).messages,[]);
});

test('相册移除、断线重连、删除详情与同页面换号', {timeout:75_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const peer=await app.login(app.accounts[1]);
  const raw=await readFile('apps/web/public/favicon.png');
  async function add() {
    const id=crypto.randomUUID();
    assert.equal((await app.call('room/album/'+id,{cookie:peer,method:'PUT',raw,contentType:'image/png'})).status,201);
    return id;
  }
  async function remove(id:string) {
    assert.equal((await app.call('room/album/'+id,{cookie:peer,method:'DELETE'})).status,200);
  }
  const saved=await add(), stale=await add(), other=await add(), removedOffline=await add();
  const seeded=await app.call('room/moments/with-album',{cookie:peer,method:'PUT',input:{
    title:'合成保留配图',date:'2026-03-03',kind:'memory',body:'',albumPhotoIds:[saved],shareAI:false,
  }});
  assert.equal(seeded.status,200);
  async function login(page:Page,index=0) {
    await page.getByLabel('账号',{exact:true}).fill(app.accounts[index].login);
    await page.getByLabel('密码',{exact:true}).fill(app.accounts[index].password);
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.locator('.timeline').waitFor();
  }
  async function open() {
    const page=await browser.newPage({viewport:{width:1280,height:820}});
    page.setDefaultTimeout(4200);
    await page.goto(app.origin);
    return page;
  }
  const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
  const tile=(page:Page,id:string)=>page.locator('.nf-lib-photo').filter({has:page.locator('img[src$="'+id+'"]')});
  const linked=(page:Page,id:string)=>page.locator('.story-photos img[src$="'+id+'"]');
  await t.test('同一照片移出相册后关闭相册大图，已保存的回忆仍能看图',async()=>{
    const page=await open();
    await login(page);
    await button(page,'双人相册').click();
    await tile(page,saved).click();
    await page.locator('.image-viewer').waitFor();
    await remove(saved);
    await page.locator('.image-viewer').waitFor({state:'hidden'});
    await button(page,'两个人的时光簿').click();
    await button(page,'共同回忆').click();
    await page.locator('.story-open').first().click();
    await page.locator('.story-source').click();
    await page.locator('.image-viewer img[src$="'+saved+'"]').waitFor();
    await page.close();
  });
  await t.test('只读校验限登录用户与九个唯一 ID，不返回已移除或未知照片',async()=>{
    const check=(ids:string[],cookie?:string)=>app.call('room/album/active',{cookie,method:'POST',input:{ids}});
    assert.equal((await check([other])).status,401);
    for(const ids of [[],[other,other],[other,'bad'],Array.from({length:10},()=>crypto.randomUUID())])
      assert.equal((await check(ids,peer)).status,400);
    const result=await check([other,saved,crypto.randomUUID(),stale],peer);
    assert.equal(result.status,200);
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.deepEqual(result.body,{ids:[other,stale]});
    assert.equal((await app.call('room/album/'+saved,{cookie:peer})).status,200);
  });
  await t.test('相册选择只剔除已移除的那张，校验不可用时不清空',async()=>{
    const page=await open();
    await login(page);
    const extra=await add();
    await button(page,'双人相册').click();
    await button(page,'选择照片').click();
    await tile(page,other).click();
    await tile(page,extra).click();
    await page.getByText('已选 2/9 张').waitFor();
    await remove(extra);
    await page.getByText('已选 1/9 张').waitFor();
    assert.equal(await tile(page,other).getAttribute('aria-pressed'),'true');
    await page.route('**/api/room/album/active',route=>route.fulfill({status:404}));
    await Promise.all([
      page.waitForResponse(res=>res.url().endsWith('/room/album/active') && res.status()===404),
      button(page,'写回忆').click(),
    ]);
    await linked(page,other).waitFor();
    await page.close();
  });
  await t.test('保留已保存的配图和文字，只移除草稿中在线及离线失效的新增图片',async()=>{
    const page=await open();
    let disconnected=false;
    let active:WebSocketRoute|undefined;
    await page.routeWebSocket(url=>url.host===new URL(app.origin).host && url.pathname==='/ws',async socket=>{
      if (disconnected) { await socket.close({code:1001}); return; }
      active=socket;
      socket.connectToServer();
    });
    await login(page);
    await button(page,'两个人的时光簿').click();
    await button(page,'共同回忆').click();
    await button(page,'编辑 合成保留配图').click();
    await page.getByLabel('标题').fill('未保存的合成标题');
    await page.locator('.moments-editor textarea').fill('未保存的合成正文');
    await button(page,'从双人相册选图').click();
    for(const id of [stale,other,removedOffline]) await tile(page,id).click();
    await button(page,'添加到回忆').click();
    assert.equal(await page.locator('.story-photos img').count(),4);
    await remove(stale);
    await linked(page,stale).waitFor({state:'detached'});
    assert.ok(active);
    disconnected=true;
    await page.context().setOffline(true);
    await active.close({code:1001});
    await page.locator('.topbar .presence').getByText('正在重连').waitFor({state:'attached'});
    await remove(removedOffline);
    disconnected=false;
    await page.context().setOffline(false);
    await linked(page,removedOffline).waitFor({state:'detached',timeout:12000});
    assert.equal(await page.getByLabel('标题').inputValue(),'未保存的合成标题');
    assert.equal(await page.locator('.moments-editor textarea').inputValue(),'未保存的合成正文');
    for(const id of [saved,other]) await linked(page,id).waitFor();
    await button(page,'保存回忆').click();
    await page.locator('.story-open').filter({hasText:'未保存的合成标题'}).waitFor();
    assert.deepEqual((await app.store().moments())[0].albumPhotoIds,[saved,other]);
    await page.close();
  });
  await t.test('对方删除正在查看的详情后只需返回一次',async()=>{
    const page=await open();
    await login(page);
    await button(page,'两个人的时光簿').click();
    await button(page,'共同回忆').click();
    await page.locator('.story-open').first().click();
    await page.locator('.story-detail').waitFor();
    await page.locator('.story-source').first().click();
    await page.locator('.image-viewer').waitFor();
    const {id,revision}=(await app.store().moments())[0];
    assert.equal((await app.call('room/moments',{cookie:peer,method:'DELETE',input:{id,revision}})).status,200);
    await page.locator('.moments-list').waitFor();
    await page.locator('.image-viewer').waitFor({state:'hidden'});
    await button(page,'返回').click();
    await page.getByLabel('消息',{exact:true}).waitFor();
    await page.close();
  });
  await t.test('同页面真正退出并换身份，不恢复旧历史栈、上传者、选择和草稿',async()=>{
    const page=await open();
    await login(page);
    await page.getByLabel('消息',{exact:true}).fill('账号切换前的草稿');
    await button(page,'双人相册').click();
    await page.getByLabel('上传者').selectOption('b');
    await button(page,'选择照片').click();
    await tile(page,other).click();
    await page.getByText('已选 1/9 张').waitFor();
    await page.locator('.rail-settings').click();
    await button(page,'退出').click();
    await button(page,'仍要退出').click();
    await login(page,1);
    await page.goBack();
    assert.equal(await page.getByLabel('消息',{exact:true}).inputValue(),'');
    await button(page,'双人相册').click();
    assert.equal(await page.getByLabel('上传者').inputValue(),'');
    await button(page,'选择照片').click();
    await page.getByText('已选 0/9 张').waitFor();
    await page.close();
  });
});

test('双人相册在弱网按照片核实提交，不重复发送已保存的照片', {timeout:65_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const endpoint=/\/api\/room\/album\/[0-9a-f-]{36}$/;
  const active='**/api/room/album/active';
  const picture='apps/web/public/icon-192.png';
  const button=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
  // Reuse the two synthetic logins in memory across isolated page contexts.
  const sessions=await Promise.all(app.accounts.map(async account=>{
    const p=await browser.newPage();
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(account.login);
    await p.getByLabel('密码',{exact:true}).fill(account.password);
    await button(p,'登录').click();
    await p.locator('.timeline').waitFor();
    const state=await p.context().storageState();
    await p.close();
    return state;
  }));
  const open=async(width=390,member=0)=>{
    const p=await browser.newPage({viewport:{width,height:780},hasTouch:width<600,storageState:sessions[member]});
    p.setDefaultTimeout(3200);
    await p.goto(app.origin);
    await p.locator('.timeline').waitFor();
    await visit(p,'双人相册',width<600);
    await p.locator('.nf-lib-images .blank, .nf-lib-images .nf-lib-month').first().waitFor();
    return p;
  };
  const upload=async(p:Page,files=[picture])=>{
    await p.getByLabel('选取相册照片').setInputFiles(files);
    await button(p,'确认上传').click();
  };
  const chooseRemoval=async(p:Page)=>{
    await startRemoval(p);
    await button(p,'确认移除').click();
  };
  await t.test('批量上传一张回执丢失、一张发送前断网，只有未确认的需要重试',async st=>{
    const p=await open(320);
    st.after(()=>p.close());
    const sent:string[]=[];
    await p.route(endpoint,async route=>{
      const r=route.request();
      if(r.method()!=='PUT')return route.continue();
      sent.push(r.url());
      if(sent.length===1) assert.equal((await route.fetch()).status(),201);
      if(sent.length<=2)return route.abort();
      await route.continue();
    });
    await upload(p,[picture,'apps/web/public/icon-512.png',picture]);
    await button(p,'正在上传…').waitFor({state:'hidden'});
    assert.equal(sent.length,3);
    assert.equal((await app.store().albumPage()).photos.length,2);
    const retry=button(p,'重试上传');
    assert.equal(await retry.count(),1);
    await p.getByRole('button',{name:'预览 icon-512.png'}).waitFor();
    await retry.tap();
    await p.getByRole('region',{name:'上传预览'}).waitFor({state:'detached'});
    assert.deepEqual(sent.slice(3),[sent[1]]);
    assert.equal((await app.store().albumPage()).photos.length,3);
  });
  await t.test('服务端已移除但回执丢失，核对结果且不重复移除',async st=>{
    const p=await open(1280);
    const peer=await open(390,1);
    st.after(async()=>{await p.close();await peer.close();});
    const removed=await p.getByRole('img',{name:'相册照片'}).first().getAttribute('src');
    const peerImage=peer.locator('img[src="'+removed+'"]');
    await peerImage.waitFor();
    let writes=0;
    await p.route(endpoint,async route=>{
      if(route.request().method()!=='DELETE')return route.continue();
      writes++;
      const result=await route.fetch();
      assert.equal(result.status(),200);
      await route.abort();
    });
    const before=(await app.store().albumPage()).photos.length;
    await chooseRemoval(p);
    await p.getByText('已从双人相册移除。',{exact:true}).waitFor({timeout:1700});
    assert.equal(writes,1);
    await peerImage.waitFor({state:'detached'});
    assert.equal((await app.store().albumPage()).photos.length,before-1);
    assert.equal(await p.getByText(/移除失败/).count(),0);
  });
  await t.test('只看对方时本人上传成功有提示，不悄悄改变筛选',async st=>{
    const p=await open();
    st.after(()=>p.close());
    const filter=p.getByLabel('上传者');
    await filter.selectOption('b');
    await p.locator('.nf-lib-images .blank').waitFor();
    await upload(p);
    await p.getByRole('region',{name:'上传预览'}).waitFor({state:'hidden'});
    assert.equal(await filter.inputValue(),'b');
    await p.getByText(/已上传 1 张/).waitFor({timeout:1700});
    await button(p,'查看全部照片').tap();
    assert.equal(await filter.inputValue(),'');
    await p.getByRole('button',{name:/打开图片 我/}).first().waitFor();
  });
  await t.test('回执和补查都不可信时保留预览，手动重试只读核对已存的图片',async st=>{
    const p=await open();
    st.after(()=>p.close());
    const sent:string[]=[];
    await p.route(endpoint,async route=>{
      if(route.request().method()!=='PUT')return route.continue();
      sent.push(route.request().url());
      assert.equal((await route.fetch()).status(),201);
      await route.abort();
    });
    await p.route(active, route=>route.fulfill({json:{ids:[crypto.randomUUID()]}}),{times:1});
    await upload(p);
    await p.getByText('还未确认，请联网后重试。').waitFor();
    const photo=p.getByRole('img',{name:'待上传照片'});
    await photo.waitFor();
    const checked=p.waitForResponse(r=>r.url().endsWith('/album/active')&&r.ok());
    await button(p,'重试上传').tap();
    assert.deepEqual((await (await checked).json()).ids,[sent[0].split('/').at(-1)]);
    await photo.waitFor({state:'detached'});
    assert.equal(sent.length,1);
  });
  await t.test('重试补查遇到身份失效，不再发送照片数据',async st=>{
    const p=await open();
    st.after(()=>p.close());
    let reads=0,writes=0;
    await p.route(endpoint,route=>{
      if(route.request().method()!=='PUT')return route.continue();
      writes++;
      return route.abort();
    });
    await p.route(active,route=>++reads===1?route.abort():route.fulfill({status:401}));
    await upload(p);
    await button(p,'重试上传').tap();
    await button(p,'正在上传…').waitFor({state:'hidden'});
    assert.equal(reads,2);
    assert.equal(writes,1);
    await p.getByRole('img',{name:'待上传照片'}).waitFor();
  });
  await t.test('移除请求未到达时保留照片，只有再次确认才重新提交',async st=>{
    const p=await open();
    st.after(()=>p.close());
    const deletes:string[]=[];
    await p.route(endpoint,route=>{
      if(route.request().method()!=='DELETE')return route.continue();
      deletes.push(route.request().url());
      return deletes.length===1?route.abort():route.continue();
    });
    const before=(await app.store().albumPage()).photos.length;
    await chooseRemoval(p);
    await p.getByText('还未确认移除，请联网后查看相册。').waitFor();
    assert.equal(deletes.length,1);
    assert.equal((await app.store().albumPage()).photos.length,before);
    await button(p,'确认移除').click();
    await p.getByText('已从双人相册移除。').waitFor();
    assert.deepEqual(deletes,[deletes[0],deletes[0]]);
    assert.equal((await app.store().albumPage()).photos.length,before-1);
  });
  await t.test('核对失败不宣称移除成功，也不会自动再删一遍',async st=>{
    const p=await open();
    st.after(()=>p.close());
    let deletes=0;
    await p.route(endpoint,async route=>{
      if(route.request().method()!=='DELETE')return route.continue();
      deletes++;
      assert.equal((await route.fetch()).status(),200);
      await route.abort();
    });
    await p.route(active,route=>route.abort());
    await chooseRemoval(p);
    await p.getByText('还未确认移除，请联网后查看相册。').waitFor();
    assert.equal(await p.getByText('已从双人相册移除。').count(),0);
    assert.equal(deletes,1);
  });
  await t.test('批量上传首张被拒绝后不再尝试后续照片',async st=>{
    const p=await open();
    st.after(()=>p.close());
    let writes=0;
    await p.route(endpoint,route=>{
      if(route.request().method()!=='PUT')return route.continue();
      writes++;
      return route.fulfill({status:403});
    });
    await upload(p,[picture,picture]);
    await button(p,'正在上传…').waitFor({state:'hidden'});
    assert.equal(writes,1);
    assert.equal(await p.getByRole('img',{name:'待上传照片'}).count(),2);
    await p.getByText('请核对登录身份后再上传。').waitFor();
    await p.unroute(endpoint);
    const retry=button(p,'核对身份并上传');
    await p.route(active,route=>route.abort(),{times:1});
    const before=(await app.store().albumPage()).photos.length;
    await retry.click();
    await retry.waitFor();
    assert.equal((await app.store().albumPage()).photos.length,before);
    await retry.click();
    await p.getByRole('region',{name:'上传预览'}).waitFor({state:'detached'});
    assert.equal((await app.store().albumPage()).photos.length,before+2);
  });
  for(const method of ['PUT','DELETE']){
    await t.test(method+' 等待结果时不混入另一项操作',async st=>{
      const p=await open();
      st.after(()=>p.close());
      const gate=Promise.withResolvers<void>();
      const started=Promise.withResolvers<void>();
      await p.route(endpoint,async route=>{
        if(route.request().method()!==method)return route.continue();
        started.resolve();
        await gate.promise;
        await route.abort();
      });
      await p.getByLabel('选取相册照片').setInputFiles(picture);
      await startRemoval(p);
      const uploading=method==='PUT';
      try {
        await button(p,uploading?'确认上传':'确认移除').click();
        await started.promise;
        assert.equal(await button(p,uploading?'确认移除':'确认上传').isDisabled(),true);
      } finally { gate.resolve(); }
      await p.getByText(uploading?'还未确认，请联网后重试。':'还未确认移除，请联网后查看相册。').waitFor();
    });
  }
  await t.test('九张回执全部中断只补查一批，每张照片都只存一份',async st=>{
    const p=await open();
    st.after(()=>p.close());
    const sends:string[]=[], queries:string[][]=[];
    const before=(await app.store().albumPage()).photos.length;
    await p.route(endpoint,async route=>{
      if(route.request().method()!=='PUT')return route.continue();
      sends.push(route.request().url().split('/').at(-1)!);
      assert.equal((await route.fetch()).status(),201);
      await route.abort();
    });
    await p.route(active,route=>{
      queries.push(route.request().postDataJSON().ids);
      return route.continue();
    });
    await upload(p,Array.from({length:9},()=>picture));
    await p.getByRole('region',{name:'上传预览'}).waitFor({state:'detached',timeout:8000});
    assert.equal(new Set(sends).size,9);
    assert.deepEqual(queries,[sends]);
    const stored=(await app.store().albumPage()).photos.map(item=>item.id);
    assert.equal(stored.length,before+9);
    assert.ok(sends.every(id=>stored.includes(id)));
  });
  await t.test('另一端先移除再收到上传中断，原编号重试不能把照片重新放回来',async st=>{
    const p=await open();
    st.after(()=>p.close());
    const peer=await app.login(app.accounts[1]);
    const before=(await app.store().albumPage()).photos.length;
    const sent:string[]=[];
    await p.route(endpoint,async route=>{
      if(route.request().method()!=='PUT')return route.continue();
      const id=route.request().url().split('/').at(-1)!;
      sent.push(id);
      if(sent.length>1)return route.continue();
      assert.equal((await route.fetch()).status(),201);
      assert.equal((await app.call('room/album/'+id,{method:'DELETE',cookie:peer})).status,200);
      await route.abort();
    });
    await upload(p);
    await button(p,'重试上传').click();
    await p.getByText('此上传已失效，请重新选图。').waitFor();
    assert.equal(sent.length,2);
    assert.equal(sent[0],sent[1]);
    assert.equal((await app.store().albumPage()).photos.length,before);
    assert.equal(await button(p,'重试上传').count(),0);
    assert.equal(await button(p,'确认上传').isDisabled(),true);
  });
  assert.deepEqual((await app.store().history(null,null)).messages,[]);
});
