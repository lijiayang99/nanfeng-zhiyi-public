import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';
import { loadAssets } from '../../apps/server/main.ts';
import type { Page } from 'playwright-core';

test('电脑粘贴截图和手机粘贴图片，确认才上传，保留草稿，不干扰其他输入框', {timeout:50000}, async t=>{
  const app = await boot({assets: await loadAssets()});
  const browser = await launch();
  t.after(async()=>{ await browser.close(); await app.cleanup(); });
  const btn=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
  const [pc,phone] = await Promise.all(app.accounts.map(async (account,i)=>{
    const p=await browser.newPage(i ? {isMobile:true,hasTouch:true,viewport:{width:320,height:630}}
      : {viewport:{width:1240,height:810}});
    p.setDefaultTimeout(4500);
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(account.login);
    await p.getByLabel('密码',{exact:true}).fill(account.password);
    await btn(p,'登录').click();
    await p.locator('.composer textarea').waitFor();
    return p;
  }));
  let uploads=0;
  for (const p of [pc,phone]) p.on('request',r=>{
    if(r.method()==='POST' && r.url().includes('/api/room/attachments')) uploads++;
  });

  // Use Chromium's isolated headless clipboard and exercise the browser's native paste event.
  await pc.bringToFront();
  await pc.context().grantPermissions(['clipboard-write','clipboard-read'],{origin:app.origin});
  const field=pc.getByLabel('消息',{exact:true});
  await field.focus();
  await pc.evaluate(()=>navigator.clipboard.writeText('保留文字'));
  await pc.keyboard.press('Control+v');
  assert.equal(await field.inputValue(),'保留文字');
  await pc.evaluate(async()=>{
    const img=await (await fetch('/icon-192.png')).blob();
    await navigator.clipboard.write([new ClipboardItem({'image/png':img})]);
  });
  await pc.keyboard.press('Control+v');
  await pc.locator('.photo-tile img').first().waitFor();
  await pc.keyboard.press('Control+v');
  assert.equal(await pc.locator('.photo-tile').count(),2);
  assert.equal(uploads,0);
  await btn(pc,'移除第2张').click();
  await btn(pc,'取消').click();
  assert.equal(await field.inputValue(),'保留文字');
  await field.evaluate(el=>el.blur());
  await pc.keyboard.press('Control+v');
  await pc.locator('.photo-tile img').first().waitFor();
  assert.equal(uploads,0);
  await pc.getByTestId('send-media').click();
  await phone.locator('.image-bubble img').first().waitFor();
  await phone.locator('.image-bubble img').first().evaluate(img=>(img as HTMLImageElement).decode());
  assert.equal(uploads,1);
  assert.equal(await field.inputValue(),'保留文字');

  await pc.getByRole('button',{name:/搜索聊天记录/}).first().click();
  await pc.getByLabel('搜索关键词').focus();
  await pc.keyboard.press('Control+v');
  assert.equal(await pc.locator('.photo-tile').count(),0);
  await btn(pc,'关闭').click();
  await phone.bringToFront();
  await phone.context().grantPermissions(['clipboard-write','clipboard-read'],{origin:app.origin});
  await phone.evaluate(async()=>{
    const png=await (await fetch('/icon-192.png')).blob();
    await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
  });
  await btn(phone,'更多功能').tap();
  if(process.env.NF_SHOTS) await phone.screenshot({path:process.env.NF_SHOTS+'/paste-menu.png'});
  await btn(phone,'粘贴图片').tap();
  await phone.locator('.photo-tile').waitFor();
  await btn(phone,'继续粘贴图片').tap();
  await phone.locator('.photo-tile').nth(1).waitFor();
  await phone.locator('.photo-tile img').evaluateAll(images=>Promise.all(images.map(img=>(img as HTMLImageElement).decode())));
  if(process.env.NF_SHOTS) await phone.screenshot({path:process.env.NF_SHOTS+'/paste-preview.png',animations:'disabled'});
  assert.ok(await phone.locator('.photo-preview').evaluate(e=>e.scrollWidth<=e.clientWidth));
  assert.ok(await phone.getByTestId('send-media').evaluate(el=>el.getBoundingClientRect().right<=innerWidth));
  await btn(phone,'取消').tap();
  assert.equal(uploads,1);

  // Simulate an embedded browser with just DataTransfer.items and mixed
  // image/plain-text representations. Never paste the accompanying URL.
  await phone.evaluate(async()=>{
    const png=await (await fetch('/icon-192.png')).blob();
    const data=new DataTransfer();
    data.items.add(new File([png],'image.png',{type:'image/png'}));
    data.setData('text/plain','https://example.invalid/no-fetch');
    const event=new ClipboardEvent('paste',{clipboardData:data,cancelable:true,bubbles:true});
    Object.defineProperty(event.clipboardData,'files',{value:[]});
    document.querySelector('textarea')!.dispatchEvent(event);
  });
  await phone.locator('.photo-tile').waitFor();
  await phone.evaluate(()=>{
    const data=new DataTransfer();
    for(let i=0;i<9;i++) data.items.add(new File(['x'],i+'.png',{type:'image/png'}));
    document.body.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,cancelable:true,bubbles:true}));
  });
  await phone.getByText(/一次最多选 9 张/).waitFor();
  assert.equal(await phone.locator('.photo-tile').count(),1);
  await phone.getByRole('alert').tap();
  await phone.getByTestId('send-media').tap();
  await pc.locator('.image-bubble img').nth(1).waitFor();
  assert.equal(await phone.locator('textarea').inputValue(),'');
  assert.equal(uploads,2);
  await phone.evaluate(()=>{Object.defineProperty(navigator.clipboard,'read',{value:()=>Promise.reject(new DOMException('denied'))});});
  await btn(phone,'更多功能').tap();
  await btn(phone,'粘贴图片').tap();
  await phone.getByText(/未能读取图片/).waitFor();
  assert.equal(await phone.locator('.photo-tile').count(),0);
  assert.equal(uploads,2);
});
