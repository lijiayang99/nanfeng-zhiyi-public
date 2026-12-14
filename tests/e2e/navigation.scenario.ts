import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Page, Locator} from 'playwright-core';
import sharp from 'sharp';
import {loadAssets} from '../../apps/server/main.ts';
import type {Message} from '../../packages/contracts/chat.ts';
import {boot} from '../helpers.ts';
import {launch} from './browser.ts';

const button=(page:Page|Locator,name:string)=>page.getByRole('button',{name,exact:true});
const scroll=(page:Page)=>page.locator('.page-scroll').evaluate(el=>el.scrollTop);
async function restored(page:Page, target:Locator, top:number) {
  await target.waitFor();
  await page.waitForFunction(() => document.querySelector('.page-scroll :focus') !== null);
  assert.ok(await target.evaluate(el=>el===document.activeElement),'返回后焦点应落在原按钮');
  assert.ok(top>0 && Math.abs(await scroll(page)-top)<=2,'返回后滚动位置应保留');
}

test('业务导航只在当前返回路径保留筛选、选图、分页、焦点、滚动及草稿', {timeout:90_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]);
  const raw=await sharp({create:{width:12,height:12,channels:3,background:'#abc'}}).png().toBuffer();
  const seqs:number[]=[];
  let firstDate='';
  for(let i=0;i<53;i++) {
    const sent=await app.call('room/messages',{cookie,method:'POST',input:{
      clientMessageId:crypto.randomUUID(),body:'导航合成记录 '+i,replyPolicy:'human-only',
    }});
    assert.equal(sent.status,201);
    const seq=(sent.body as Message).seq;
    if (!seqs.length) firstDate=new Date(Date.parse((sent.body as Message).createdAt)+8*3600000).toISOString().slice(0,10);
    seqs.push(seq);
    assert.ok((await app.call('me/favorites/'+seq,{cookie,method:'PUT',input:{favorite:true}})).status<300);
    assert.equal((await app.call('room/album/'+crypto.randomUUID(),{cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
  }
  for(let i=0;i<12;i++) {
    assert.equal((await app.call('room/moments',{cookie,method:'PUT',input:{
      kind:'memory',date:i===11 ? firstDate : '2025-06-'+String(i+1).padStart(2,'0'),title:'导航回忆 '+i,body:'',sourceSeqs:[seqs.at(-1)],shareAI:false,
    }})).status,200);
  }
  const browser=await launch();
  t.after(()=>browser.close());
  async function open(compact:boolean) {
    const page=await browser.newPage({viewport:compact?{width:390,height:760}:{width:1320,height:850}});
    page.setDefaultTimeout(4500);
    await page.goto(app.origin);
    await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
    await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
    await button(page,'登录').click();
    await page.getByLabel('消息',{exact:true}).fill('未发送的导航草稿');
    return page;
  }
  await t.test('窄屏相册经第二页写回忆、取消再返回选择，退出后新开不复用',async()=>{
    const page=await open(true);
    await button(page,'打开我们').click();
    await button(page,'双人相册').click();
    await page.getByLabel('上传者').selectOption('a');
    await button(page,'选择照片').click();
    await button(page,'加载更多').click();
    const photo=page.locator('.nf-lib-photo').nth(52);
    await photo.click();
    const top=await scroll(page);
    await button(page,'写回忆').click();
    await page.getByLabel('标题').fill('新回忆草稿');
    await button(page,'从双人相册选图').click();
    await page.locator('.nf-lib-photo').first().click();
    await page.goBack();
    assert.equal(await page.getByLabel('标题').inputValue(),'新回忆草稿');
    assert.equal(await page.locator('.story-photos img').count(),1);
    page.once('dialog',dialog=>dialog.accept());
    await button(page,'取消').click();
    await button(page,'返回').click();
    assert.equal(await page.getByLabel('上传者').inputValue(),'a');
    await page.getByText('已选 1/9 张').waitFor();
    assert.deepEqual(await page.evaluate(()=>Object.keys(history.state).sort()),['depth','nf']);
    assert.equal(await photo.getAttribute('aria-pressed'),'true');
    await restored(page,button(page,'写回忆'),top);
    await button(page,'取消选择').click();
    await page.goBack();
    await button(page,'双人相册').click();
    await button(page,'选择照片').click();
    await page.getByText('已选 0/9 张').waitFor();
    assert.equal(await page.getByLabel('上传者').inputValue(),'');
    await button(page,'关闭').click();
    assert.equal(await page.getByLabel('消息',{exact:true}).inputValue(),'未发送的导航草稿');
    await page.close();
  });
  await t.test('宽屏收藏定位第二页旧消息，系统返回恢复筛选和触发按钮',async()=>{
    const page=await open(false);
    await button(page,'我的收藏').click();
    const search=page.getByRole('searchbox');
    await Promise.all([
      page.waitForResponse(res=>new URL(res.url()).searchParams.get('q')==='导航合成'),
      search.fill('导航合成'),
    ]);
    await button(page,'加载更多').click();
    const target=page.locator('.nf-lib-result-main').nth(52);
    await target.scrollIntoViewIfNeeded();
    const top=await scroll(page);
    await target.click();
    await page.locator('.history-window [aria-current=true]').waitFor();
    await page.goBack();
    assert.equal(await search.inputValue(),'导航合成');
    await restored(page,target,top);
    await target.click();
    await page.locator('.history-window [aria-current=true]').waitFor();
    assert.ok((await app.call('me/favorites/'+seqs[0],{cookie,method:'PUT',input:{favorite:false}})).status<300);
    await button(page,'返回').click();
    assert.equal(await search.inputValue(),'导航合成');
    await button(page,'加载更多').click();
    await page.locator('.nf-lib-result-main').nth(51).waitFor();
    assert.equal(await page.locator('.nf-lib-result-main').count(),52);
    await button(page,'关闭').click();
    await button(page,'我的收藏').click();
    assert.equal(await search.inputValue(),'');
    await page.close();
  });
  await t.test('时光簿详情、编辑、原消息逐级返回原时间轴',async()=>{
    const page=await open(true);
    await button(page,'打开我们').click();
    await button(page,'两个人的时光簿').click();
    await button(page,'共同回忆').click();
    const last=page.locator('.story-open').last();
    await last.scrollIntoViewIfNeeded();
    const top=await scroll(page);
    await last.click();
    await button(page,'编辑 导航回忆 0').click();
    page.once('dialog',dialog=>dialog.accept());
    await button(page,'取消').click();
    await page.locator('.story-source').first().click();
    await page.locator('.source-return').click();
    await page.locator('.story-detail').waitFor();
    await page.goBack();
    await restored(page,last,top);
    await page.locator('.story-open').first().click();
    await button(page,'回看这一天').click();
    const day=button(page,'那天的聊天');
    await day.click();
    await page.locator('.history-window [aria-current=true]').waitFor();
    await page.goBack();
    await day.waitFor();
    await page.waitForFunction(()=>document.activeElement?.textContent==='那天的聊天');
    await button(page,'返回时间轴').click();
    await button(page,'返回').click();
    await button(page,'两个人的时光簿').waitFor();
    await page.goBack();
    assert.equal(await page.getByLabel('消息',{exact:true}).inputValue(),'未发送的导航草稿');
    await page.close();
  });
});

test('系统返回优先处理大图和通话，保留底层编辑、焦点与未读', {timeout:60_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const photo=await sharp({create:{width:16,height:16,channels:3,background:'#bc9'}}).png().toBuffer();
  const peer=await app.login(app.accounts[1]);
  const added=await app.call('room/album/'+crypto.randomUUID(),{cookie:peer,method:'PUT',contentType:'image/png',raw:photo});
  assert.equal(added.status,201);
  const browser=await launch({media:true});
  t.after(()=>browser.close());
  const [a,b]=await Promise.all(app.accounts.map(async account=>{
    const p=await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true,permissions:['microphone']});
    p.setDefaultTimeout(7000);
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(account.login);
    await p.getByLabel('密码',{exact:true}).fill(account.password);
    await button(p,'登录').click();
    await p.locator('.timeline').waitFor();
    return p;
  }));
  const dialogs:string[]=[];
  b.on('dialog',async d=>{dialogs.push(d.type());await d.dismiss()});
  const chat=b.getByLabel('消息',{exact:true});
  const click=(s:string)=>button(b,s).click();
  const depth=async(n:number)=>b.waitForFunction(value=>history.state?.depth===value,n);
  await chat.fill('合成聊天草稿');
  await click('打开我们');
  await b.getByRole('button',{name:/^双人相册/}).first().click();
  const tile=b.getByRole('button',{name:/^打开图片/}).first();
  await tile.click();
  await b.locator('.image-viewer[open]').waitFor();
  await b.goBack();
  await b.locator('.image-viewer').waitFor({state:'detached'});
  assert.ok(await tile.evaluate(el=>el===document.activeElement));
  await depth(2);
  await b.goBack();
  await b.locator('.page-us').waitFor();
  await b.getByRole('button',{name:/^两个人的时光簿/}).first().click();
  await click('共同回忆');
  await click('写下回忆');
  const editor=b.locator('.moments-editor textarea');
  const title=b.locator('.moments-editor input[maxlength]');
  await title.fill('合成标题');
  await editor.fill('合成回忆');
  await button(a,'发起语音通话').click();
  await b.getByTestId('answer').waitFor();
  await b.goBack();
  await b.getByTestId('restore-call').click();
  await a.getByTestId('minimize-call').click();
  const outgoing=a.getByLabel('消息',{exact:true});
  await outgoing.fill('呼叫期间合成草稿');
  await b.getByTestId('answer').click();
  await b.getByTestId('call-status').filter({hasText:'已接通'}).waitFor({timeout:18000});
  await b.waitForFunction(()=>!!document.activeElement?.closest('.nf-call'));
  await a.waitForFunction(()=>document.querySelector('.nf-call')?.getAttribute('data-state')==='active');
  assert.ok(await outgoing.evaluate(el=>el===document.activeElement));
  await a.getByTestId('restore-call').click();
  await b.goBack();
  await b.getByTestId('restore-call').waitFor();
  await title.focus();
  await a.getByTestId('hangup').click();
  await b.getByTestId('call-layer').waitFor({state:'detached'});
  assert.ok(await title.evaluate(el=>el===document.activeElement));
  assert.deepEqual(dialogs,[]);
  assert.equal(await editor.inputValue(),'合成回忆');
  assert.equal(await chat.inputValue(),'合成聊天草稿');
  await click('保存回忆');
  await b.locator('.story-open').filter({hasText:'合成标题'}).waitFor();
  await click('关闭');
  await depth(0);
  const file={name:'sample.png',mimeType:'image/png',buffer:photo};
  await b.locator('.composer-file').setInputFiles([file,file]);
  await click('查看第2张大图');
  await depth(-1);
  await b.goBack();
  await b.locator('.draft-photo-viewer').waitFor({state:'detached'});
  assert.equal(await b.locator('.photo-open').count(),2);
  await click('查看第1张大图');
  await button(a,'发起语音通话').click();
  await b.getByTestId('answer').waitFor();
  await b.locator('.draft-photo-viewer').waitFor({state:'detached'});
  await depth(-1);
  const incoming='合成通话遮挡消息';
  assert.equal((await app.call('room/messages',{cookie:await app.login(app.accounts[0]),method:'POST',
    input:{body:incoming,clientMessageId:crypto.randomUUID(),replyPolicy:'human-only'}})).status,201);
  await b.getByText(incoming,{exact:true}).waitFor({state:'attached'});
  const dot=a.locator('li').filter({hasText:incoming}).locator('.read-dot');
  await new Promise(r=>setTimeout(r,850));
  assert.equal(await dot.count(),0);
  await b.goBack();
  await b.getByTestId('restore-call').waitFor();
  await dot.waitFor();
  await b.getByTestId('restore-call').click();
  await click('拒绝');
  await depth(0);
  assert.equal(await b.locator('.photo-open').count(),2);
  assert.deepEqual(dialogs,[]);
});

test('迟到的关图动作和旧通知不能关闭新预览，用户的第一次系统返回仍有效', {timeout:30_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const photo=await sharp({create:{width:16,height:16,channels:3,background:'#abc'}}).png().toBuffer();
  for (const mode of ['action','event','user-first','twice'] as const) await t.test(mode,async()=>{
    const page=await browser.newPage({viewport:{width:390,height:844}});
    try {
      page.setDefaultTimeout(4500);
      await page.goto(app.origin);
      await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
      await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
      await button(page,'登录').click();
      const text=page.getByLabel('消息',{exact:true});
      await text.fill('合成预览草稿');
      await page.locator('.composer-file').setInputFiles({name:'photo.png',mimeType:'image/png',buffer:photo});
      const view=page.locator('.draft-photo-viewer[open]');
      const open=()=>button(page,'查看第1张大图').click();
      await open();
      await view.waitFor();
      // Hold either the actual movement or only the resulting notification.
      const hold=()=>page.evaluateHandle(kind=>{
        let deliver: (()=>void) | undefined;
        if(kind==='event') {
          window.addEventListener('popstate',e=>{
            e.stopImmediatePropagation();
            deliver=()=>window.dispatchEvent(new PopStateEvent('popstate',{state:e.state}));
          },{capture:true,once:true});
        } else {
          const back=history.back.bind(history);
          history.back=()=>{history.back=back;deliver=back};
        }
        return ()=>deliver;
      },mode);
      const pending=[];
      for (let i=0; i<(mode==='twice'?2:1); i++) {
        const delayed=await hold();
        pending.push(delayed);
        await button(page,'关闭照片预览').click();
        await page.waitForFunction(ready=>!!ready(),delayed);
        await open();
        await view.waitFor();
        if (mode==='user-first') {
          await page.goBack();
          await view.waitFor({state:'detached'});
          await open();
          await view.waitFor();
        } else {
          await page.waitForTimeout(1800);
        }
      }
      for (const delayed of pending) {
        await delayed.evaluate(deliver=>new Promise<void>(resolve=>{
          window.addEventListener('popstate',()=>resolve(),{once:true});
          deliver()!();
        }));
        await page.waitForFunction(()=>history.state.depth===-1);
        assert.ok(await view.isVisible());
      }
      await page.goBack();
      await view.waitFor({state:'detached'});
      assert.equal(await page.locator('.photo-open').count(),1);
      assert.equal(await page.evaluate(()=>history.state.depth),0);
      await button(page,'移除第1张').click();
      assert.equal(await text.inputValue(),'合成预览草稿');
    } finally {await page.close()}
  });
});
