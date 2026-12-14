import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Page } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import type { Message } from '../../packages/contracts/chat.ts';
import type { WallpaperChange } from '../../packages/contracts/wallpaper.ts';
import { boot, type Account } from '../helpers.ts';
import { launch } from './browser.ts';

const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const panel=(page:Page)=>page.getByRole('region',{name:'聊天壁纸',exact:true});
const choice=(page:Page,name:string)=>panel(page).getByRole('button',{name,exact:true});
const layer=(page:Page)=>page.locator('.chat .wall > .wallpaper-layer');
const path='**/api/room/wallpaper';

async function enter(page:Page,origin:string,account:Account) {
  page.setDefaultTimeout(5500);
  await page.goto(origin);
  await page.getByLabel('账号',{exact:true}).fill(account.login);
  await page.getByLabel('密码',{exact:true}).fill(account.password);
  await button(page,'登录').click();
  await button(page,'打开我们').waitFor();
}

async function style(page:Page) {
  await button(page,'更多').click();
  await button(page,'外观与头像').click();
  await panel(page).waitFor();
  await choice(page,'我的壁纸').waitFor();
}

test('双端预览、共享与个人覆盖、丢回执、相册移除及三主题对比和滚动', {timeout:42000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const aCookie=await app.login(app.accounts[0]);
  const id=crypto.randomUUID();
  const photo=await sharp({create:{width:180,height:96,channels:3,background:'#f96327'}}).png().toBuffer();
  const uploaded=await app.call(`room/album/${id}`,{cookie:aCookie,method:'PUT',raw:photo,contentType:'image/png'});
  assert.equal(uploaded.status,201);
  assert.equal((await app.call('room/moments/with-album',{cookie:aCookie,method:'PUT',input:{kind:'memory',title:'合成相册回忆',date:'2026-01-02',body:'',albumPhotoIds:[id]}})).status,200);
  const browser=await launch();
  t.after(()=>browser.close());
  const a=await browser.newPage({viewport:{width:320,height:700},isMobile:true,hasTouch:true});
  const b=await browser.newPage({viewport:{width:950,height:780}});
  const messages:Message[]=Array.from({length:33},(_,index)=>({seq:index+1,clientMessageId:crypto.randomUUID(),speakerId:'a',
    origin:'human',bodyType:'text',body:'合成只读场景 '+index,attachment:null,readByPeer:true,createdAt:'2026-01-02T09:00:00.000Z'}));
  await a.route(/\/api\/room\/messages(?:\?|$)/,route=>route.fulfill({json:{
    messages:new URL(route.request().url()).searchParams.has('after_seq')?[]:messages,more:false,
  }}));
  await Promise.all([enter(a,app.origin,app.accounts[0]),enter(b,app.origin,app.accounts[1])]);
  const timeline=a.locator('.chat .timeline');
  await timeline.locator('.bubble').last().waitFor();
  const scroll=await timeline.evaluate(element=>{element.scrollTop=145;return element.scrollTop;});
  assert.ok(scroll>0);
  await style(a);
  await choice(a,'共同壁纸').click();
  await choice(a,'浅雾').click();
  assert.equal(await panel(a).locator('.wallpaper-preview [data-wallpaper="mist"]').count(),1);
  assert.equal(await layer(a).count(),0);
  assert.equal(await layer(b).count(),0);
  await choice(a,'取消预览').click();
  assert.equal(await layer(a).count(),0);
  await choice(a,'浅雾').click();
  let submitted=0;
  await a.route(path,async route=>{
    if(route.request().method()!=='PUT')return route.continue();
    submitted++;
    assert.equal((await route.fetch()).status(),200);
    return route.abort('failed');
  });
  await choice(a,'确认共同壁纸').click();
  await panel(a).getByText('已保存共同壁纸。',{exact:true}).waitFor();
  assert.equal(submitted,1);
  await a.unroute(path);
  await layer(b).locator('..').locator('[data-wallpaper="mist"]').waitFor();
  assert.equal(await timeline.evaluate(element=>element.scrollTop),scroll);
  for (const theme of ['落日晚霞','雨后青梅','月光小夜曲']) {
    await button(a,theme).click();
    const contrast=await timeline.locator('.meta').first().evaluate(element=>{
      function luminance(text:string) {
        const [r,g,b]=Array.from(text.matchAll(/[\d.]+/g),match=>Number(match[0])/255);
        const linear=(v:number)=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4;
        return .2126*linear(r)+.7152*linear(g)+.0722*linear(b);
      }
      const style=getComputedStyle(element);
      const values=[luminance(style.color),luminance(style.backgroundColor)].sort((x,y)=>y-x);
      return { ratio:(values[0]+.05)/(values[1]+.05), opaque:style.backgroundColor.startsWith('rgb(') };
    });
    assert.ok(contrast.opaque&&contrast.ratio>=4.5,theme+' '+contrast.ratio);
  }
  assert.equal(await panel(a).evaluate(element=>element.scrollWidth<=element.clientWidth+1),true);
  await style(b);
  await choice(b,'从双人相册选图').click();
  await choice(b,'预览相册照片 1').click();
  await panel(b).locator('.wallpaper-preview img').waitFor();
  assert.equal(await layer(b).getAttribute('data-wallpaper'),'mist');
  await choice(b,'确认我的壁纸').click();
  await panel(b).getByText('已保存我的壁纸。',{exact:true}).waitFor();
  const layerPhoto=layer(b).locator('img');
  await layerPhoto.waitFor();
  const blob=await layerPhoto.getAttribute('src');
  assert.ok(blob && blob.startsWith('blob:'));
  assert.equal(await layer(a).getAttribute('data-wallpaper'),'mist');
  const held=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  await b.route(path,async route=>{
    if(route.request().method()!=='GET')return route.continue();
    held.resolve();
    await release.promise;
    await route.continue().catch(()=>undefined);
  });
  assert.equal((await app.call(`room/album/${id}`,{cookie:aCookie,method:'DELETE'})).status,200);
  await held.promise;
  await layerPhoto.waitFor({state:'detached'});
  assert.equal(await b.evaluate(async url=>fetch(url).then(()=>true,()=>false),blob),false);
  release.resolve();
  await layer(b).locator('..').locator('[data-wallpaper="mist"]').waitFor();
  await b.unroute(path);
  assert.equal((await app.call(`room/album/${id}`,{cookie:aCookie})).status,200);
  await choice(b,'主题原样').click();
  await choice(b,'确认我的壁纸').click();
  await panel(b).getByText(/当前为主题原样/).waitFor();
  assert.equal(await layer(b).count(),0);
  await choice(b,'跟随共同壁纸').click();
  await choice(b,'确认我的壁纸').click();
  await layer(b).waitFor();
  await choice(b,'共同壁纸').click();
  await choice(b,'恢复主题原样').click();
  await choice(b,'确认共同壁纸').click();
  await layer(a).waitFor({state:'detached'});
  assert.deepEqual(await app.store().history(null,null),{ messages:[],more:false });
});

test('相册壁纸在换号核对前即时隐藏，旧服务照常使用主题默认', {timeout:28000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]);
  const id=crypto.randomUUID();
  const photo=await sharp({create:{width:8,height:8,channels:3,background:'#a87967'}}).png().toBuffer();
  assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw:photo,contentType:'image/png'})).status,201);
  const input:WallpaperChange={scope:'personal',version:null,changeId:crypto.randomUUID(),value:{kind:'photo',id}};
  assert.equal((await app.call('room/wallpaper',{cookie,method:'PUT',input})).status,200);
  const browser=await launch();
  t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:390,height:760}});
  const a=await context.newPage();
  await a.route('**/api/room/wallpaper/photo/*',route=>route.fulfill({status:503,json:{}}));
  await enter(a,app.origin,app.accounts[0]);
  await style(a);
  await choice(a,'重新加载当前壁纸').waitFor();
  assert.equal(await layer(a).count(),0);
  await a.unroute('**/api/room/wallpaper/photo/*');
  await choice(a,'重新加载当前壁纸').click();
  await layer(a).locator('img').waitFor();
  const blocked=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  await a.route(/\/api\/room(?:\/|\?|$)/,async route=>{
    if(route.request().url().endsWith('/api/room'))blocked.resolve();
    await release.promise;
    await route.continue().catch(()=>undefined);
  });
  await context.clearCookies();
  assert.equal((await context.request.post(app.origin+'/api/session',{data:app.accounts[1],headers:{Origin:app.origin}})).status(),200);
  await a.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await blocked.promise;
  assert.equal(await layer(a).count(),0);
  release.resolve();
  await a.getByLabel('账号',{exact:true}).waitFor();

  const legacy=await browser.newPage({viewport:{width:390,height:760}});
  await legacy.route(path,route=>route.fulfill({status:404,json:{}}));
  await enter(legacy,app.origin,app.accounts[1]);
  await button(legacy,'更多').click();
  await button(legacy,'外观与头像').click();
  await button(legacy,'雨后青梅').click();
  assert.equal(await panel(legacy).count(),0);
  assert.equal(await layer(legacy).count(),0);
  assert.equal(await legacy.locator('.room.leaf').count(),1);
});

test('跨端冲突先核对，未落库不换壁纸，选图续页只读相册', {timeout:26000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[1]);
  const raw=await sharp({create:{width:20,height:20,channels:3,background:'#fdb031'}}).png().toBuffer();
  for(let index=0;index<2;index++){
    assert.equal((await app.call('room/album/'+crypto.randomUUID(),{cookie,method:'PUT',raw,contentType:'image/png'})).status,201);
  }
  const album=(await app.call('room/album?order=shared',{cookie})).body as {photos:unknown[];orderVersion:string};
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:760}});
  await enter(page,app.origin,app.accounts[0]);
  await style(page);
  await choice(page,'共同壁纸').click();
  await choice(page,'浅雾').click();
  const remote:WallpaperChange={scope:'shared',version:null,changeId:crypto.randomUUID(),value:{kind:'preset',preset:'dusk'}};
  assert.equal((await app.call('room/wallpaper',{cookie,method:'PUT',input:remote})).status,200);
  await layer(page).waitFor();
  assert.equal(await layer(page).getAttribute('data-wallpaper'),'dusk');
  await choice(page,'按最新设置核对预览').waitFor();
  assert.equal(await choice(page,'确认共同壁纸').isDisabled(),true);
  await choice(page,'按最新设置核对预览').click();
  const attempts:WallpaperChange[]=[];
  await page.route(path,route=>{
    if(route.request().method()!=='PUT')return route.continue();
    attempts.push(route.request().postDataJSON());
    return attempts.length===1?route.abort('failed'):route.continue();
  });
  await choice(page,'确认共同壁纸').click();
  await panel(page).getByText('没有收到保存确认，请核对后按原选择重试。',{exact:true}).waitFor();
  assert.equal(await layer(page).getAttribute('data-wallpaper'),'dusk');
  assert.equal(await panel(page).locator('.wallpaper-preview [data-wallpaper="mist"]').count(),1);
  await choice(page,'确认共同壁纸').click();
  await panel(page).getByText('已保存共同壁纸。',{exact:true}).waitFor();
  assert.deepEqual(attempts[0],attempts[1]);
  let pages=0;
  await page.route(/\/api\/room\/album\?/,route=>{
    pages++;
    const before=new URL(route.request().url()).searchParams.has('before_id');
    return route.fulfill({json:{photos:album.photos.slice(before?1:0,before?2:1),orderVersion:album.orderVersion,more:!before}});
  });
  await choice(page,'我的壁纸').click();
  await choice(page,'从双人相册选图').click();
  await choice(page,'更多相册照片').click();
  await choice(page,'预览相册照片 2').click();
  await panel(page).locator('.wallpaper-preview img').waitFor();
  await choice(page,'取消预览').click();
  assert.equal(pages,2);
  assert.equal(await layer(page).getAttribute('data-wallpaper'),'mist');
  assert.equal(attempts.length,2);
});

test('窄屏选相册后在原坐标连点，不能立即确认共同壁纸', {timeout:25000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser=await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:320,height:720},isMobile:true,hasTouch:true});
  const photo=await sharp({create:{width:10,height:10,channels:3,background:'#ab7053'}}).png().toBuffer();
  const stamp='2026-08-25T02:00:00.000Z';
  const photos=Array.from({length:28},()=>({id:crypto.randomUUID(),width:10,height:10,createdAt:stamp,uploaderId:'a'}));
  await page.route(/\/api\/room\/album\?/,route=>route.fulfill({json:{photos,more:false,orderVersion:crypto.randomUUID()}}));
  await page.route(/\/api\/room\/(?:album|wallpaper\/photo)\/[0-9a-f-]+$/,route=>route.fulfill({contentType:'image/png',body:photo}));
  let puts=0;
  await page.route(path,route=>{
    if(route.request().method()==='PUT'){puts++;return route.fulfill({status:409,json:{}});}
    return route.continue();
  });
  await enter(page,app.origin,app.accounts[0]);
  await style(page);
  await choice(page,'共同壁纸').click();
  await choice(page,'从双人相册选图').click();
  const tile=choice(page,'预览相册照片 15');
  const point=await tile.evaluate(element=>{
    element.scrollIntoView({block:'nearest'});
    const box=element.getBoundingClientRect();
    return {x:box.left+box.width/2,y:box.top+box.height/2};
  });
  assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('button')?.getAttribute('aria-label'),point),'预览相册照片 15');
  const began=await page.evaluate(()=>performance.now());
  await page.touchscreen.tap(point.x,point.y);
  await page.waitForTimeout(90);
  const hit=await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('button')?.textContent,point);
  assert.equal(hit,'确认共同壁纸',JSON.stringify({point,confirm:await choice(page,'确认共同壁纸').boundingBox()}));
  await page.touchscreen.tap(point.x,point.y);
  assert.equal(await choice(page,'确认共同壁纸').isDisabled(),true);
  assert.equal(puts,0);
  await panel(page).locator('.wallpaper-preview img').waitFor();
  const response=page.waitForResponse(result=>result.request().method()==='PUT'&&result.url().endsWith('/api/room/wallpaper'));
  await choice(page,'确认共同壁纸').click();
  assert.equal((await response).status(),409);
  assert.equal(puts,1);
  assert.ok(await page.evaluate(start=>performance.now()-start,began)>=750);
});

test('损坏的非空照片不能确认，直接选图和跟随共同都须解码成功', {timeout:25000},async t=>{
  const app=await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const cookie=await app.login(app.accounts[0]), id=crypto.randomUUID();
  const photo=await sharp({create:{width:18,height:18,channels:3,background:'#c57a61'}}).png().toBuffer();
  assert.equal((await app.call('room/album/'+id,{cookie,method:'PUT',raw:photo,contentType:'image/png'})).status,201);
  const input:WallpaperChange={scope:'shared',version:null,changeId:crypto.randomUUID(),value:{kind:'photo',id}};
  assert.equal((await app.call('room/wallpaper',{cookie,method:'PUT',input})).status,200);
  const browser=await launch();
  t.after(()=>browser.close());
  const b=await browser.newPage({viewport:{width:390,height:720}});
  const imagePath='**/api/room/wallpaper/photo/'+id;
  await b.route(imagePath,route=>route.fulfill({status:200,contentType:'image/png',body:Buffer.from('not a decodable PNG')}));
  await enter(b,app.origin,app.accounts[1]);
  await style(b);
  const preview=b.getByRole('region',{name:'壁纸预览',exact:true});
  async function assertBadPreview(){
    await b.waitForFunction(()=>{
      const preview=document.querySelector('[aria-label="壁纸预览"]');
      const image=preview?.querySelector('img');
      return preview?.textContent?.includes('暂时无法加载照片')||image?.complete&&image.naturalWidth===0;
    });
    assert.equal(await choice(b,'确认我的壁纸').isDisabled(),true);
    await preview.getByRole('button',{name:'重试照片',exact:true}).waitFor();
  }
  await choice(b,'从双人相册选图').click();
  await choice(b,'预览相册照片 1').click();
  await assertBadPreview();
  await choice(b,'取消预览').click();
  await choice(b,'跟随共同壁纸').click();
  await assertBadPreview();
  await b.unroute(imagePath);
  await preview.getByRole('button',{name:'重试照片',exact:true}).click();
  const image=preview.locator('img');
  await image.waitFor();
  assert.ok(await image.evaluate(element=>(element as HTMLImageElement).naturalWidth)>0);
  assert.equal(await choice(b,'确认我的壁纸').isDisabled(),true);
  await choice(b,'确认我的壁纸').click();
  await panel(b).getByText('已保存我的壁纸。',{exact:true}).waitFor();
});
