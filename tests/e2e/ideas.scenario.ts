import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import type {Page,WebSocketRoute} from 'playwright-core';
import {loadAssets} from '../../apps/server/main.ts';
import {tokenDigest} from '../../apps/server/store.ts';
import {PAGE_SIZE} from '../../packages/contracts/chat.ts';
import {boot,type Account} from '../helpers.ts';
import {launch} from './browser.ts';

const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const click=(page:Page,name:string)=>button(page,name).click();
async function visit(page:Page){
  await click(page,'更多');
  await click(page,'我的改进建议');
  await page.locator('.ideas').waitFor();
}
async function login(page:Page,origin:string,account:Account) {
  page.setDefaultTimeout(6000);
  await page.goto(origin);
  await page.getByLabel('账号',{exact:true}).fill(account.login);
  await page.getByLabel('密码',{exact:true}).fill(account.password);
  await click(page,'登录');
}
const hold=()=>({received:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()});

test('单条建议需主动确认，只传自己的标记。丢回执、定位、断线、另一端撤销与原消息撤回', {timeout:55000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]);
  const body='合成建议片段';
  await app.call('room/messages',{cookie,method:'POST',input:{clientMessageId:crypto.randomUUID(),body,replyPolicy:'human-only'}});
  const errors:string[]=[];
  let live:WebSocketRoute|undefined,disconnected=false;
  const [a,b]=await Promise.all(app.accounts.map(async(account,index)=>{
    const page=await browser.newPage({viewport:index?{width:1280,height:800}:{width:320,height:640}});
    page.on('pageerror',e=>errors.push(e.message));
    if (!index) await page.routeWebSocket(url=>url.host===new URL(app.origin).host&&url.pathname==='/ws',async socket=>{
      if(disconnected){await socket.close({code:1001});return;}
      live=socket;
      socket.connectToServer();
    });
    await login(page,app.origin,account);
    await page.locator('#msg-1').waitFor();
    await page.getByText('已连接',{exact:true}).waitFor();
    return page;
  }));
  await visit(b);
  await b.locator('.ideas .blank').waitFor();
  await a.getByLabel('消息',{exact:true}).fill('合成草稿');
  await a.locator('#msg-1 .meta').click();
  await click(a,'改进建议');
  await click(a,'取消');
  assert.deepEqual(await app.store().ideas('a',null),{items:[],more:false});
  const writes:unknown[]=[];
  await a.route('**/api/me/ideas/1',async route=>{
    if(route.request().method()!=='PUT') return route.continue();
    writes.push(route.request().postDataJSON());
    await route.fetch();
    await route.abort();
  });
  await click(a,'改进建议');
  await click(a,'确认标记');
  await a.getByText('当前已标为改进建议。').waitFor();
  assert.deepEqual(writes,[{marked:true,ideaRevision:0}]);
  await click(a,'知道了');
  await a.keyboard.press('Escape');
  await a.unroute('**/api/me/ideas/1');
  assert.equal(await b.locator('.idea-entry').count(),0);
  await visit(a);
  const entry=a.locator('.idea-entry');
  await entry.getByText(body).waitFor();
  assert.ok(await a.locator('.ideas').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await a.locator('.idea-link').click();
  await a.locator('#msg-1.highlight').waitFor();
  assert.equal(await a.getByLabel('消息',{exact:true}).inputValue(),'合成草稿');
  await a.goBack();
  await entry.waitFor();
  await click(a,'撤销标记');
  await click(a,'确认撤销标记');
  await a.locator('.ideas .blank').waitFor();
  assert.ok(live);
  disconnected=true;
  await a.context().setOffline(true);
  await live.close({code:1001});
  await a.getByText('重新连接后会重新核对建议。').waitFor();
  assert.equal((await app.call('me/ideas/1',{cookie,method:'PUT',input:{marked:true,ideaRevision:2}})).status,200);
  disconnected=false;
  await a.context().setOffline(false);
  await entry.waitFor({timeout:12000});
  await click(a,'撤销标记');
  await button(a,'确认撤销标记').waitFor();
  assert.equal((await app.call('me/ideas/1',{cookie,method:'PUT',input:{marked:false,ideaRevision:3}})).status,200);
  await a.locator('.ideas .blank').waitFor();
  assert.equal(await button(a,'确认撤销标记').count(),0);
  await click(b,'关闭');
  await b.locator('#msg-1 .meta').click();
  await click(b,'改进建议');
  await click(b,'确认标记');
  await b.getByText('当前已标为改进建议。').waitFor();
  await click(b,'知道了');
  await b.keyboard.press('Escape');
  await visit(b);
  await b.locator('.idea-entry').getByText(body).waitFor();
  assert.equal((await app.call('room/messages/1',{cookie,method:'DELETE'})).status,200);
  await b.locator('.ideas .blank').waitFor();
  assert.equal(await b.locator('.ideas').getByText(body).count(),0);
  assert.deepEqual(errors,[]);
});

test('列表迟到和失败重试、第二页定位返回和焦点恢复', {timeout:35000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]),db=app.store();
  const digest=tokenDigest((await db.pair('a',true)).token);
  const count=PAGE_SIZE+3;
  for(let i=1;i<=count;i++){
    await db.write(digest,crypto.randomUUID(),{text:'合成定位-'+i,attachmentId:null,replyPolicy:'human-only'});
    await db.changeIdea(digest,i,{marked:true,ideaRevision:0});
  }
  const page=await browser.newPage({viewport:{width:390,height:760}});
  await login(page,app.origin,app.accounts[0]);
  await page.getByText('对方不在线',{exact:true}).waitFor();
  let calls=0;
  const {received,release}=hold();
  await page.route('**/api/me/ideas',async route=>{
    if(++calls===1)return route.abort();
    if(calls>2)return route.continue();
    const response=await route.fetch();
    received.resolve();
    await release.promise;
    await route.fulfill({response}).catch(()=>{});
  });
  await visit(page);
  await click(page,'加载失败，点击重试');
  await received.promise;
  try{
    assert.equal((await app.call('me/ideas/'+count,{cookie,method:'PUT',input:{marked:false,ideaRevision:1}})).status,200);
    await page.locator('.idea-entry').first().waitFor();
  }finally{ release.resolve(); }
  const entries=page.locator('.idea-entry');
  assert.equal(await entries.count(),PAGE_SIZE);
  assert.equal(await entries.getByText('合成定位-'+count,{exact:true}).count(),0);
  await click(page,'下一页');
  const target=page.locator('.idea-link').filter({has:page.getByText('合成定位-1',{exact:true})});
  await target.click();
  await page.locator('.history-window article[aria-current=true]').getByText('合成定位-1',{exact:true}).waitFor();
  await page.goBack();
  await target.waitFor();
  assert.equal(await entries.count(),2);
  assert.equal(await target.evaluate(el=>el===document.activeElement),true);
  await click(page,'上一页');
  await button(page,'下一页').waitFor();
  assert.equal(await entries.getByText('合成定位-'+count,{exact:true}).count(),0);
});

test('同身份并发后旧查询和旧回执都不能误报，换号挡住旧页', {timeout:35000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]);
  await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body:'合成并发建议',replyPolicy:'human-only',
  }});
  const change=async(marked:boolean,ideaRevision:number)=>{
    const result=await app.call('me/ideas/1',{cookie,method:'PUT',input:{marked,ideaRevision}});
    assert.equal(result.status,200);
  };
  await change(true,0);
  const page=await browser.newPage({viewport:{width:390,height:760}});
  await login(page,app.origin,app.accounts[0]);
  await page.getByText('对方不在线',{exact:true}).waitFor();
  const read=hold(),write=hold();
  let reads=0,writes=0;
  await page.route('**/api/me/ideas/1',async route=>{
    const held=route.request().method()==='PUT' ? (++writes===1?write:null) : (++reads===1?read:null);
    if (!held) return route.continue();
    const response=await route.fetch();
    held.received.resolve();
    await held.release.promise;
    await route.fulfill({response}).catch(()=>{});
  });
  await page.locator('#msg-1 .meta').click();
  await click(page,'改进建议');
  await read.received.promise;
  try { await change(false,1); } finally { read.release.resolve(); }
  await click(page,'确认标记');
  await write.received.promise;
  try { await change(false,3); } finally { write.release.resolve(); }
  await page.getByText('当前未标为改进建议。').waitFor();
  assert.ok(reads>=3);
  assert.equal(writes,1);
  assert.equal(await page.getByText('当前已标为改进建议。').count(),0);
  await click(page,'知道了');
  await click(page,'改进建议');
  await button(page,'确认标记').waitFor();
  const context=page.context();
  await context.clearCookies();
  const changed=await context.request.post(app.origin+'/api/session',{headers:{Origin:app.origin},data:app.accounts[1]});
  assert.equal(changed.status(),200);
  const response=page.waitForResponse(r=>r.url().endsWith('/api/me/ideas/1')&&r.request().method()==='PUT');
  await click(page,'确认标记');
  assert.equal((await response).status(),401);
  await page.getByLabel('账号',{exact:true}).waitFor();
  assert.deepEqual(await app.store().ideas('b',null),{items:[],more:false});
});

test('撤销未送达且核对中断，只重查当前标记，回到单条菜单仍可自愿撤销', {timeout:35000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]);
  await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body:'合成撤销',replyPolicy:'human-only',
  }});
  await app.call('me/ideas/1',{cookie,method:'PUT',input:{marked:true,ideaRevision:0}});
  const page=await browser.newPage({viewport:{width:580,height:320}});
  await login(page,app.origin,app.accounts[0]);
  await page.getByText('对方不在线',{exact:true}).waitFor();
  let writes=0,checks=0;
  await page.route('**/api/me/ideas/1',async route=>{
    if(route.request().method()==='PUT' && ++writes===1)return route.abort();
    if(route.request().method()==='GET' && ++checks===2)return route.abort();
    return route.continue();
  });
  await visit(page);
  await click(page,'撤销标记');
  await click(page,'确认撤销标记');
  await click(page,'重新核对');
  await page.getByText('当前已标为改进建议。').waitFor();
  assert.equal(writes,1);
  assert.equal(checks,3);
  await click(page,'知道了');
  await click(page,'关闭');
  await page.locator('#msg-1 .meta').click();
  await click(page,'改进建议');
  await click(page,'确认撤销标记');
  await page.getByText('当前未标为改进建议。').waitFor();
  assert.equal(writes,2);
  assert.deepEqual(await app.store().ideas('a',null),{items:[],more:false});
});

for (const single of [false,true]) test('切换身份立即遮蔽'+(single?'单条标记和确认':'建议列表')+'，失败重试只恢复同一身份的新读取',
  {timeout:32000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]);
  await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body:'合成标签间身份核验',replyPolicy:'human-only',
  }});
  const mark=async(marked:boolean,ideaRevision:number)=>{
    assert.equal((await app.call('me/ideas/1',{cookie,method:'PUT',input:{marked,ideaRevision}})).status,200);
  };
  await mark(true,0);
  const context=await browser.newContext({viewport:{width:390,height:760}});
  const page=await context.newPage();
  await login(page,app.origin,app.accounts[0]);
  await page.getByText('对方不在线',{exact:true}).waitFor();
  if(single){
    await page.locator('#msg-1 .meta').click();
    await click(page,'改进建议');
    await button(page,'确认撤销标记').waitFor();
  } else {
    await visit(page);
    await page.locator('.idea-entry').waitFor();
  }
  const original=await context.cookies(app.origin);
  const switchTo=async(account:Account)=>{
    await context.clearCookies();
    const response=await context.request.post(app.origin+'/api/session',{headers:{Origin:app.origin},data:account});
    assert.equal(response.status(),200);
  };
  const protectedRequests=/\/api\/(?:room(?:\/|\?|$)|me\/(?:mail|ideas)(?:\/|\?|$))/;
  const room=hold(),read=hold();
  let fail=true,reads=0,writes=0;
  t.after(()=>{room.release.resolve();read.release.resolve();});
  await page.route(protectedRequests,async route=>{
    const url=route.request().url();
    if(url.includes('/api/me/ideas')){
      if(route.request().method()==='PUT')writes++;
      else reads++;
      read.received.resolve();
      await read.release.promise;
    }
    if(url.endsWith('/api/room'))room.received.resolve();
    await room.release.promise;
    if(fail)return route.abort().catch(()=>{});
    return route.continue().catch(()=>{});
  });
  await switchTo(app.accounts[1]);
  const hiddenNow=await page.evaluate(single=>{
    if (single) window.dispatchEvent(new Event('focus'));
    else window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
    return !document.querySelector('.idea-entry,.idea-decision,.recall-confirm blockquote');
  },single);
  assert.ok(hiddenNow,'身份核对发起时必须同步移除旧内容');
  await room.received.promise;
  const hidden=async()=>{
    assert.equal(await page.locator('.idea-entry,.idea-decision,.recall-confirm blockquote').count(),0);
    for(const name of ['确认撤销标记','确认标记','撤销标记'])assert.equal(await button(page,name).count(),0);
    assert.equal(writes,0);
  };
  await hidden();
  room.release.resolve();
  await button(page,'重新核对身份').waitFor();
  await hidden();
  if(single){
    await click(page,'取消');
    for(const name of ['引用回复','收藏','共同珍藏','写进回忆','复制文字','撤回'])assert.ok(await button(page,name).isEnabled());
    await click(page,'撤回');
    await click(page,'取消');
    await click(page,'改进建议');
    await button(page,'重新核对身份').waitFor();
    await hidden();
  }
  assert.equal(reads,0);
  await mark(false,1);
  // Restore the original synthetic login, not a new outbox scope.
  await context.clearCookies();
  await context.addCookies(original);
  fail=false;
  await click(page,'重新核对身份');
  await read.received.promise;
  assert.equal(await page.locator('.idea-entry').count(),0);
  assert.equal(await button(page,'确认撤销标记').count(),0);
  read.release.resolve();
  if(single){
    await button(page,'确认标记').waitFor();
    assert.ok(await button(page,'确认标记').isDisabled());
  }else await page.locator('.ideas .blank').waitFor();
  assert.equal(reads,1);
  assert.equal(writes,0);
  await switchTo(app.accounts[1]);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await page.getByLabel('账号',{exact:true}).waitFor();
  assert.equal(writes,0);
  assert.deepEqual(await app.store().ideas('b',null),{items:[],more:false});
});

for (const width of [320,390]) test('对方图片操作末行连击不能代确认标记或撤销 '+width,{timeout:32000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[1]);
  const upload=await app.call('room/attachments?kind=image',{cookie,method:'POST',
    raw:await readFile('apps/web/art/dusk.webp'),contentType:'image/webp'});
  assert.equal(upload.status,201);
  const attachmentId=(upload.body as {attachment:{id:string}}).attachment.id;
  assert.equal((await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),attachmentId,replyPolicy:'human-only',
  }})).status,201);
  const page=await browser.newPage({viewport:{width,height:720}});
  await login(page,app.origin,app.accounts[0]);
  await page.getByText('对方不在线',{exact:true}).waitFor();
  let writes=0;
  page.on('request',r=>{if(r.url().endsWith('/api/me/ideas/1') && r.method()==='PUT')writes++;});
  await page.locator('#msg-1 .meta').click();
  for(const marked of [false,true]){
    const confirm=button(page,marked?'确认撤销标记':'确认标记');
    const count=writes;
    const menu=button(page,'改进建议');
    await menu.waitFor();
    const box=await menu.boundingBox();
    assert.ok(box);
    const x=width===320?233:285.5,y=671;
    assert.ok(x>=box.x && x<=box.x+box.width && y>=box.y && y<=box.y+box.height);
    await page.mouse.click(x,y);
    await page.waitForTimeout(90);
    await page.mouse.click(x,y);
    await page.waitForTimeout(80);
    assert.equal(writes,count);
    await confirm.waitFor();
    assert.ok(await confirm.isDisabled());
    await page.waitForFunction(()=>document.querySelector<HTMLButtonElement>('.idea-decision .primary')?.disabled===false);
    assert.ok(await confirm.isEnabled());
    await click(page,'取消');
    await menu.click();
    await confirm.waitFor();
    assert.ok(await confirm.isDisabled());
    await confirm.click();
    await page.getByText(marked?'当前未标为改进建议。':'当前已标为改进建议。').waitFor();
    assert.equal(writes,count+1);
    await click(page,'知道了');
  }
  assert.deepEqual(await app.store().ideaState('a',1),{seq:1,marked:false,ideaRevision:2});
});
