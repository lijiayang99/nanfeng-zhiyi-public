import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Page,WebSocketRoute} from 'playwright-core';
import {loadAssets} from '../../apps/server/main.ts';
import {tokenDigest} from '../../apps/server/store.ts';
import {PAGE_SIZE} from '../../packages/contracts/chat.ts';
import {boot} from '../helpers.ts';
import {launch} from './browser.ts';

const click=(page:Page,name:string)=>page.getByRole('button',{name,exact:true}).click();
async function visit(page:Page){
  await click(page,'打开我们');
  await click(page,'共同珍藏');
  await page.locator('.treasures').waitFor();
}

test('共同珍藏需主动确认、丢回执只核对，双人可定位，断线移出与撤回保持一致', {timeout:60_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]),body='合成海边散步';
  assert.equal((await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body,replyPolicy:'human-only',
  }})).status,201);
  const errors:string[]=[];
  let live:WebSocketRoute|undefined,disconnected=false;
  const [a,b]=await Promise.all(app.accounts.map(async(account,index)=>{
    const page=await browser.newPage({viewport:index?{width:1280,height:800}:{width:320,height:650}});
    page.setDefaultTimeout(5500);
    page.on('pageerror',e=>errors.push(e.message));
    if (index) await page.routeWebSocket(url=>url.host===new URL(app.origin).host&&url.pathname==='/ws',async socket=>{
      if(disconnected){await socket.close({code:1001});return;}
      live=socket;
      socket.connectToServer();
    });
    await page.goto(app.origin);
    await page.getByLabel('账号',{exact:true}).fill(account.login);
    await page.getByLabel('密码',{exact:true}).fill(account.password);
    await click(page,'登录');
    await page.locator('#msg-1').waitFor();
    await page.getByText('已连接',{exact:true}).waitFor();
    return page;
  }));
  await visit(b);
  await b.locator('.treasures .blank').waitFor();
  await a.locator('#msg-1 .meta').click();
  await click(a,'收藏');
  await a.locator('#msg-1 .meta svg:first-child').waitFor();
  await a.locator('#msg-1 .meta').click();
  await click(a,'共同珍藏');
  await click(a,'取消');
  assert.equal(await b.locator('.treasure-entry').count(),0);
  assert.deepEqual(await app.store().treasures('b',null),{items:[],more:false});
  let writes=0;
  await a.route('**/api/room/treasures/1',async route=>{
    if(route.request().method()!=='PUT') return route.continue();
    writes++;
    await route.fetch();
    await route.abort();
  });
  await click(a,'共同珍藏');
  await click(a,'确认分享');
  await click(a,'重新核对');
  await a.getByText('你已分享过这条消息。').waitFor();
  assert.equal(writes,1);
  await click(a,'知道了');
  await a.keyboard.press('Escape');
  await b.locator('.treasure-entry').getByText(body).waitFor();
  assert.equal(await b.getByRole('button',{name:'移出我的分享'}).count(),0);
  await b.locator('.treasure-link').click();
  await b.locator('#msg-1.highlight').waitFor();
  await visit(a);
  await a.locator('.treasure-entry').waitFor();
  await b.locator('#msg-1 .meta').click();
  await click(b,'共同珍藏');
  await click(b,'确认分享');
  await a.getByText('两个人都分享了').waitFor();
  assert.equal(await a.locator('.treasure-entry').count(),1);
  assert.ok(await a.locator('.treasures').evaluate(el=>el.scrollWidth<=el.clientWidth));
  await visit(b);
  await click(b,'移出我的分享');
  await b.getByText(/对方分享的这一份仍保留/).waitFor();
  await click(b,'确认移出');
  await a.getByText('我分享的').waitFor();
  assert.ok(live);
  disconnected=true;
  await b.context().setOffline(true);
  await live.close({code:1001});
  await b.getByText('重新连接后会重新核对共同珍藏。').waitFor();
  assert.equal(await b.locator('.treasure-entry').count(),0);
  await a.unroute('**/api/room/treasures/1');
  await click(a,'移出我的分享');
  await click(a,'确认移出');
  await a.locator('.treasures .blank').waitFor();
  assert.deepEqual(await app.store().favoriteStatus('a',[1]),[1]);
  assert.equal((await app.store().history(null,null)).messages[0].body,body);
  disconnected=false;
  await b.context().setOffline(false);
  await b.locator('.treasures .blank').waitFor({timeout:12000});
  assert.equal((await app.call('room/treasures/1',{cookie,method:'PUT',input:{shared:true,treasureRevision:2}})).status,200);
  for(const p of [a,b]) await p.locator('.treasure-entry').getByText(body).waitFor();
  assert.equal((await app.call('room/messages/1',{cookie,method:'DELETE'})).status,200);
  for(const p of [a,b]) {
    await p.locator('.treasures .blank').waitFor();
    assert.equal(await p.locator('.treasures').getByText(body).count(),0);
  }
  assert.deepEqual(errors,[]);
});

test('迟到的旧列表不能复活已移出的珍藏，定位第二页后返回保留位置', {timeout:35_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[1]),db=app.store();
  const digest=tokenDigest((await db.pair('b',true)).token);
  const count=PAGE_SIZE+3;
  for(let i=1;i<=count;i++){
    await db.write(digest,crypto.randomUUID(),{text:'合成定位-'+i,attachmentId:null,replyPolicy:'human-only'});
    await db.changeTreasure(digest,i,{shared:true,treasureRevision:0});
  }
  const page=await browser.newPage({viewport:{width:390,height:760}});
  page.setDefaultTimeout(6000);
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(page,'登录');
  await page.getByText('对方不在线',{exact:true}).waitFor();
  let first=true;
  const received=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),done=Promise.withResolvers<void>();
  await page.route('**/api/room/treasures',async route=>{
    if(!first)return route.continue();
    first=false;
    const response=await route.fetch();
    received.resolve();
    await release.promise;
    await route.fulfill({response}).catch(()=>{});
    done.resolve();
  });
  await visit(page);
  await received.promise;
  try{
    assert.equal((await app.call('room/treasures/'+count,{cookie,method:'PUT',
      input:{shared:false,treasureRevision:1}})).status,200);
    await page.locator('.treasure-entry').first().waitFor();
  }finally{ release.resolve(); }
  await done.promise;
  const entries=page.locator('.treasure-entry');
  assert.equal(await entries.count(),PAGE_SIZE);
  assert.equal(await entries.getByText('合成定位-'+count,{exact:true}).count(),0);
  await click(page,'加载更多');
  const target=page.locator('.treasure-link').filter({has:page.getByText('合成定位-1',{exact:true})});
  await target.click();
  await page.locator('.history-window article[aria-current=true]').getByText('合成定位-1',{exact:true}).waitFor();
  await page.goBack();
  await target.waitFor();
  assert.equal(await entries.count(),count-1);
  assert.equal(await target.evaluate(el=>el===document.activeElement),true);
  assert.equal(await entries.getByText('合成定位-'+count,{exact:true}).count(),0);
});

test('同账号另端移出时，旧查询与保存回执均不能确认已分享，旧移出确认随事态变化关闭', {timeout:35000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const cookie=await app.login(app.accounts[0]);
  await app.call('room/messages',{cookie,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body:'合成并发分享',replyPolicy:'human-only',
  }});
  const change=async(shared:boolean,treasureRevision:number)=>{
    const result=await app.call('room/treasures/1',{cookie,method:'PUT',input:{shared,treasureRevision}});
    assert.equal(result.status,200);
  };
  await change(true,0);
  const page=await browser.newPage({viewport:{width:390,height:760}});
  page.setDefaultTimeout(4500);
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(page,'登录');
  await page.getByText('对方不在线',{exact:true}).waitFor();
  const hold=()=>({received:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()});
  const read=hold(),write=hold();
  let reads=0,writes=0;
  await page.route('**/api/room/treasures/1',async route=>{
    const held=route.request().method()==='PUT' ? (++writes===1?write:null) : (++reads===1?read:null);
    if (!held) return route.continue();
    const response=await route.fetch();
    held.received.resolve();
    await held.release.promise;
    await route.fulfill({response}).catch(()=>{});
  });
  const confirm=page.getByRole('button',{name:'确认分享',exact:true});
  await page.locator('#msg-1 .meta').click();
  await click(page,'共同珍藏');
  await read.received.promise;
  try { await change(false,1); } finally { read.release.resolve(); }
  await confirm.waitFor();
  assert.ok(reads>=2);
  const requests=reads;
  await confirm.click();
  await write.received.promise;
  try { await change(false,3); } finally { write.release.resolve(); }
  await confirm.waitFor();
  assert.ok(reads>requests);
  assert.equal(writes,1);
  assert.equal(await page.getByText('已分享到共同珍藏',{exact:true}).count(),0);
  assert.equal(await page.getByText('你已分享过这条消息。').count(),0);
  await confirm.click();
  await page.getByText('已分享到共同珍藏',{exact:true}).waitFor();
  assert.equal(writes,2);
  await visit(page);
  await click(page,'移出我的分享');
  const remove=page.getByRole('button',{name:'确认移出',exact:true});
  await remove.waitFor();
  await change(false,5);
  await change(true,6);
  await remove.waitFor({state:'detached'});
  await page.getByRole('button',{name:'移出我的分享',exact:true}).waitFor();
  assert.equal(writes,2);
  assert.deepEqual(await app.store().treasureState('a',1),{seq:1,sharedBy:['a'],treasureRevision:7});
});
