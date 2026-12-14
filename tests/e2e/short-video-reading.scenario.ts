import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Page } from 'playwright-core';
import WebSocket from 'ws';
import { startChat } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { tokenDigest } from '../../apps/server/store.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

const clipButton = (page:Page) => page.getByRole('button',{name:'播放短片，0:08'});
const clipDialog = (page:Page) => page.getByRole('dialog',{name:'短片',exact:true});
type PlayerWindow = Window & { testClip?:HTMLVideoElement; testClipUrl?:string; revokedClipUrls?:Set<string> };

async function fixture(t:TestContext, extraRows=0) {
  const app = await boot();
  t.after(app.cleanup);
  const store = app.store();
  const owner = await app.login(app.accounts[0]);
  const digest = tokenDigest(owner.split('=')[1]);
  const write = (text:string, replyToSeq?:number) => store.write(digest,randomUUID(),{
    text,replyToSeq,attachmentId:null,replyPolicy:'human-only',
  });
  await write('[视频]');
  const id=randomUUID(), requestId=randomUUID();
  const names={video:randomBytes(24).toString('hex')+'.mp4',cover:randomBytes(24).toString('hex')+'.jpg'};
  const file=join(app.mediaRoot,names.video), cover=join(app.mediaRoot,names.cover);
  const ffmpeg=(args:string[])=>execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error',...args],{timeout:15_000});
  ffmpeg(['-f','lavfi','-i','testsrc2=size=144x256:r=12:d=8','-f','lavfi','-i','sine=frequency=320:duration=8',
    '-c:v','libx264','-preset','ultrafast','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',file]);
  ffmpeg(['-i',file,'-frames:v','1','-threads','1',cover]);
  const clip={video:{key:names.video,bytes:(await stat(file)).size},cover:{key:names.cover,bytes:(await stat(cover)).size},
    width:144,height:256,durationMs:8000,hasAudio:true};
  const ticket={id,requestId};
  assert.equal((await store.videoDecision(digest,ticket,{kind:'begin',expiresAt:Date.now()+60_000})).state,'waiting');
  assert.deepEqual(await store.videoDecision(digest,ticket,{kind:'publish',data:clip,promote:async()=>{}}),{state:'inserted',seq:2});
  await write('带引用的合成消息',2);
  for(let n=0;n<extraRows;n++) await write('合成后文 '+n);
  const site=await startChat(store,app.media,await loadAssets(),{port:0});
  t.after(site.close);
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:660}});
  page.setDefaultTimeout(6000);
  const path=site.origin+'/api/room/videos/'+id;
  await page.addInitScript(()=>{
    const revoked = new Set<string>();
    (window as PlayerWindow).revokedClipUrls = revoked;
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.add(url); revoke(url); };
  });
  async function signIn(member:0|1) {
    const signed=await page.request.post(site.origin+'/api/session',{
      headers:{Origin:site.origin},data:{...app.accounts[member],remember:true},
    });
    assert.equal(signed.status(),200);
  }
  async function visit(member:0|1) {
    await signIn(member);
    await page.goto(site.origin);
    await clipButton(page).waitFor();
    await page.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('#msg-2 .clip-bubble')?.disabled);
  }
  return { page,visit,site,owner,path,signIn };
}

async function play(page:Page) {
  await clipButton(page).click();
  const player=clipDialog(page).locator('video');
  const playButton=clipDialog(page).getByRole('button',{name:'播放短片',exact:true});
  await page.waitForFunction(()=>{
    const d=document.querySelector('.clip-viewer');
    return (d?.querySelector('video')?.currentTime ?? 0)>.15 ||
      [...(d?.querySelectorAll('button')??[])].some(button=>button.textContent==='播放短片');
  });
  if(await playButton.isVisible()) await playButton.click();
  await page.waitForFunction(()=>{
    const v=document.querySelector('.clip-viewer video') as HTMLVideoElement|null;
    return v && v.currentTime>.2 && v.videoWidth===144 && v.buffered.length>0;
  });
  await player.evaluate(video=>{
    const testWindow=window as PlayerWindow;
    testWindow.testClip=video as HTMLVideoElement;
    testWindow.testClipUrl=(video as HTMLVideoElement).src;
  });
}

async function stopped(page:Page) {
  await clipDialog(page).waitFor({state:'detached'});
  await page.waitForFunction(()=>{
    const v=(window as PlayerWindow).testClip;
    return v && v.paused && !v.getAttribute('src') && !v.getAttribute('poster') &&
      v.readyState===0 && v.networkState===0 && !v.buffered.length;
  });
  assert.equal(await page.evaluate(()=>{
    const {testClipUrl, revokedClipUrls}=window as PlayerWindow;
    return !!testClipUrl && revokedClipUrls?.has(testClipUrl);
  }),true);
}

test('聊天短片在三主题窄屏稳定呈现，按需解码，保留引用、草稿及原位', {timeout:40_000}, async t=>{
  const {page,visit,site,owner,path}=await fixture(t,18);
  const seen:{url:string;member:string|undefined}[]=[];
  page.on('request',request=>{
    if(request.url().startsWith(path))seen.push({url:request.url(),member:request.headers()['x-nf-member']});
  });
  await visit(0);
  for(const [i,theme] of ['peach','leaf','night'].entries()){
    if(i){
      assert.equal((await fetch(site.origin+'/api/me/look',{method:'PUT',
        headers:{Origin:site.origin,Cookie:owner,'Content-Type':'application/json'},
        body:JSON.stringify({theme,faces:{a:0,b:1},large:false}),
      })).status,200);
      await page.reload();
    }
    await page.locator('.room.'+theme).waitFor();
    await clipButton(page).scrollIntoViewIfNeeded();
    const box=await clipButton(page).boundingBox();
    assert.ok(box&&box.x>=0&&box.x+box.width<=320&&box.height>box.width);
  }
  assert.equal(await page.locator('#msg-1 p').textContent(),'[视频]');
  assert.equal(await page.locator('#msg-1 .clip-bubble').count(),0);
  assert.equal(await page.locator('#msg-2 p').count(),0);
  const quote=page.locator('#msg-3 .quotation');
  assert.match(await quote.textContent() ?? '',/\[短片\]/);
  await quote.click();
  await page.locator('#msg-2.highlight').waitFor();
  await page.waitForFunction(()=>document.querySelector<HTMLImageElement>('#msg-2 img[src^="blob:"]')?.naturalWidth===144);
  assert.ok(seen.some(row=>row.url===path+'/cover'&&row.member==='a'));
  assert.equal(seen.some(row=>row.url===path),false);
  await page.getByRole('textbox',{name:'消息',exact:true}).fill('未发送的草稿');
  await clipButton(page).scrollIntoViewIfNeeded();
  const scroll=await page.locator('.timeline').evaluate(el=>el.scrollTop);
  await play(page);
  assert.ok(seen.some(row=>row.url===path&&row.member==='a'));
  await clipDialog(page).locator('video').evaluate(v=>{(v as HTMLVideoElement).currentTime=4.2;});
  await page.waitForFunction(()=>document.querySelector<HTMLVideoElement>('.clip-viewer video')!.currentTime>4.3);
  await page.getByRole('button',{name:'关闭短片'}).click();
  await stopped(page);
  assert.equal(await page.getByRole('textbox',{name:'消息',exact:true}).inputValue(),'未发送的草稿');
  assert.ok(Math.abs(await page.locator('.timeline').evaluate(el=>el.scrollTop)-scroll)<=2);
  await play(page);
  await page.evaluate(()=>history.back());
  await stopped(page);

  await page.locator('#msg-2 .meta').click();
  assert.equal(await page.getByRole('button',{name:'复制文字'}).count(),0);
  await page.getByRole('button',{name:'撤回',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'撤回并重新编辑'}).count(),0);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'引用回复',exact:true}).click();
  assert.match(await page.locator('.composer-reply').textContent() ?? '',/\[短片\]/);
});

test('来电和对方实际撤回立即停止浏览器缓冲，已撤回的资源不可再次读取', {timeout:40_000}, async t=>{
  const {page,visit,site,owner,path}=await fixture(t);
  await visit(1);
  await play(page);
  const call=new WebSocket(site.origin.replace(/^http/,'ws')+'/ws',{headers:{Origin:site.origin,Cookie:owner}});
  t.after(()=>call.terminate());
  await once(call,'open');
  call.send(JSON.stringify({type:'call.invite',callId:randomUUID(),media:'audio'}));
  await page.getByRole('button',{name:'拒绝',exact:true}).waitFor();
  await stopped(page);
  await page.getByRole('button',{name:'拒绝',exact:true}).click();
  await page.getByTestId('call-layer').waitFor({state:'detached'});
  assert.equal(await clipDialog(page).count(),0);
  await play(page);
  assert.equal((await fetch(site.origin+'/api/room/messages/2',{method:'DELETE',headers:{Origin:site.origin,Cookie:owner}})).status,200);
  await page.locator('#msg-2.withdrawn').waitFor();
  await stopped(page);
  assert.equal(await clipButton(page).count(),0);
  assert.equal(await page.getByText('引用的消息已撤回',{exact:true}).count(),1);
  assert.equal((await page.request.get(path)).status(),404);
  assert.equal((await page.request.get(path+'/cover')).status(),404);
});

test('旧服务安全回退，后台丢弃在途短片，换号恢复期间不展示旧图或播放器', {timeout:40_000}, async t=>{
  const {page,visit,site,signIn,path}=await fixture(t);
  await visit(0);
  await page.route(path,route=>route.fulfill({status:404,contentType:'application/json',body:'{"error":"not_found"}'}),{times:1});
  await clipButton(page).click();
  await page.getByText('暂时无法播放这段短片。',{exact:true}).waitFor();
  const mediaSeen=Promise.withResolvers<void>(), releaseMedia=Promise.withResolvers<void>();
  t.after(()=>releaseMedia.resolve());
  await page.route(path,async route=>{
    const response=await route.fetch();
    mediaSeen.resolve();
    await releaseMedia.promise;
    await route.fulfill({response}).catch(()=>undefined);
  },{times:1});
  await page.getByRole('button',{name:'重试播放',exact:true}).click();
  await mediaSeen.promise;
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await clipDialog(page).waitFor({state:'detached'});
  assert.equal(await page.locator('.clip-bubble img').count(),0);
  releaseMedia.resolve();
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await page.waitForFunction(()=>!document.querySelector<HTMLButtonElement>('.clip-bubble')?.disabled);
  await play(page);

  const check=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  await page.route(site.origin+'/api/room',async route=>{
    check.resolve();
    await release.promise;
    await route.continue().catch(()=>undefined);
  });
  await page.context().clearCookies();
  await signIn(1);
  await page.evaluate(()=>{
    window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true}));
    window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
  });
  await check.promise;
  await stopped(page);
  assert.equal(await page.locator('.clip-bubble img').count(),0);
  assert.equal(await page.locator('.clip-bubble:enabled').count(),0);
  release.resolve();
  await page.getByRole('button',{name:'登录',exact:true}).waitFor();
  assert.equal(await page.locator('.clip-bubble').count(),0);
});
