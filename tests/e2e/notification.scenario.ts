import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Page} from 'playwright-core';
import sharp from 'sharp';
import {loadAssets} from '../../apps/server/main.ts';
import {boot} from '../helpers.ts';
import {launch} from './browser.ts';

const button=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});

// Exercise the built worker's handler and real client messaging. OS clicks and
// foreground activation require a device, so inject only those in the test worker.
async function tap(p:Page) {
  await p.evaluate(async()=>{
    await navigator.serviceWorker.register('/push-sw.js');
    const {active}=await navigator.serviceWorker.ready;
    await new Promise<void>((resolve,reject)=>{
      const channel=new MessageChannel();
      channel.port1.onmessage=e=>{channel.port1.close();e.data==='ok'?resolve():reject(Error(e.data));};
      active!.postMessage('tap',[channel.port2]);
    });
  });
}

test('点提醒返回聊天，保护原有浏览位置和未提交的内容',{timeout:35000},async t=>{
  const assets=new Map(await loadAssets());
  const worker=assets.get('/push-sw.js')!;
  assets.set('/push-sw.js',{...worker,body:Buffer.from(worker.body.toString()+`
    self.addEventListener('message',e=>{
      if(e.data!=='tap')return;
      e.waitUntil((async()=>{
        try {
          WindowClient.prototype.focus=async function(){return this};
          const event=new Event('notificationclick');
          event.notification={close(){}};
          event.waitUntil=p=>event.task=p;
          self.dispatchEvent(event);
          await event.task;
          e.ports[0].postMessage('ok');
        } catch(error){e.ports[0].postMessage(String(error))}
      })());
    });`)});
  const app=await boot({assets});
  t.after(app.cleanup);
  const peer=await app.login(app.accounts[1]);
  for (const body of ['合成查询',...Array.from({length:51},(_,i)=>'合成记录'+i),'最新合成消息']) {
    assert.equal((await app.call('room/messages',{cookie:peer,method:'POST',input:{
      clientMessageId:crypto.randomUUID(),body,replyPolicy:'human-only',
    }})).status,201);
  }
  const browser=await launch({media:true});
  t.after(()=>browser.close());
  const p=await browser.newPage({viewport:{width:390,height:760}});
  p.setDefaultTimeout(4000);
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button(p,'登录').click();
  const draft=p.getByLabel('消息',{exact:true});
  await draft.fill('还没发出去');
  await button(p,'更多').click();
  await button(p,'搜索聊天记录').click();
  const box=p.getByRole('searchbox');
  await box.fill('合成查询');
  const target=p.locator('.nf-lib-result-main').first();
  await target.waitFor();
  await p.evaluate(()=>window.postMessage('nf:open-chat',location.origin));
  assert.equal(await box.inputValue(),'合成查询');
  await tap(p);
  const back=p.locator('.source-return');
  await back.waitFor();
  assert.equal(await draft.inputValue(),'还没发出去');
  await p.goBack();
  assert.equal(await box.inputValue(),'合成查询');
  await target.click();
  const selected=p.locator('.timeline .highlight');
  await selected.waitFor();
  await tap(p);
  await p.locator('.timeline:not(.timeline-context)').waitFor();
  await p.locator('.timeline').getByText('最新合成消息',{exact:true}).waitFor();
  assert.ok(await p.locator('.timeline').evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2));
  await back.click();
  await selected.waitFor();
  await p.goBack();
  assert.equal(await box.inputValue(),'合成查询');

  // A delayed session response must not take over a subsequent gesture.
  const held=Promise.withResolvers<void>();
  await p.route('**/api/room',async route=>{
    await held.promise;
    await route.continue();
  });
  const requested=p.waitForRequest('**/api/room');
  await tap(p);
  const req=await requested;
  await box.press('End');
  held.resolve();
  assert.equal(await req.response(),null);
  await p.unroute('**/api/room');
  assert.equal(await box.inputValue(),'合成查询');
  await button(p,'关闭').click();
  await button(p,'打开我们').click();
  await button(p,'双人信箱').click();
  await button(p,'写信').click();
  const letter=p.getByLabel('信件正文');
  await letter.fill('合成停留草稿');
  await tap(p);
  await p.getByText('已保留当前操作，完成后可回到聊天。').waitFor();
  assert.equal(await letter.inputValue(),'合成停留草稿');
  await button(p,'返回信箱').click();
  await button(p,'放弃草稿').click();
  await button(p,'返回').click();
  await button(p,'双人相册').click();
  await p.getByLabel('上传者').selectOption('a');
  await tap(p);
  await back.click();
  assert.equal(await p.getByLabel('上传者').inputValue(),'a');
  const photo=await sharp({create:{width:16,height:16,channels:3,background:'#bc9'}}).png().toBuffer();
  await p.getByLabel('选取相册照片').setInputFiles({name:'sample.png',mimeType:'image/png',buffer:photo});
  await button(p,'确认上传').waitFor();
  await tap(p);
  await p.getByText('已保留当前操作，完成后可回到聊天。').click();
  await button(p,'确认上传').waitFor();
  await button(p,'取消此图').click();
  await button(p,'关闭').click();
  await button(p,'打开我们').click();
  await button(p,'两个人的时光簿').click();
  await button(p,'共同回忆').click();
  await button(p,'写下回忆').click();
  const title=p.getByLabel('标题');
  await title.fill('未保存的合成回忆');
  await tap(p);
  await p.getByText('已保留当前操作，完成后可回到聊天。').click();
  assert.equal(await title.inputValue(),'未保存的合成回忆');
  p.once('dialog',d=>d.accept());
  await button(p,'取消').click();
  await button(p,'关闭').click();
  assert.equal(await draft.inputValue(),'还没发出去');
  const other=await browser.newPage();
  other.setDefaultTimeout(6000);
  await other.goto(app.origin);
  await other.getByLabel('账号',{exact:true}).fill(app.accounts[1].login);
  await other.getByLabel('密码',{exact:true}).fill(app.accounts[1].password);
  await button(other,'登录').click();
  await other.locator('.timeline').waitFor();
  await p.bringToFront();
  await button(p,'发起语音通话').click();
  const call=p.getByTestId('call-layer');
  await call.waitFor();
  await other.getByTestId('answer').click();
  await p.getByTestId('call-status').filter({hasText:'已接通'}).waitFor({timeout:12000});
  await Promise.all([p.waitForResponse('**/api/room'),tap(p)]);
  assert.ok(await call.isVisible());
  await p.getByTestId('hangup').click();
  await call.waitFor({state:'detached'});
  await button(p,'更多').click();
  await button(p,'登录管理').click();
  await p.getByRole('button',{name:'退出其他设备'}).waitFor();
  await tap(p);
  await back.waitFor();
  assert.equal(await draft.inputValue(),'还没发出去');

  await p.setViewportSize({width:1300,height:850});
  await button(p,'搜索聊天记录').click();
  await box.fill('合成查询');
  await p.route('**/api/room',route=>route.abort());
  await tap(p);
  await p.getByText('暂时无法核对登录状态，请稍后再打开聊天。').waitFor();
  assert.equal(await box.inputValue(),'合成查询');
  await p.unroute('**/api/room');
  await tap(p);
  await back.click();
  assert.equal(await box.inputValue(),'合成查询');
  await p.route('**/api/room',route=>route.fulfill({status:401}));
  await tap(p);
  await button(p,'登录').waitFor();
  assert.equal(await p.locator('.timeline').count(),0);
});
