import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import {join} from 'node:path';
import {boot} from '../helpers.ts';
import {loadAssets} from '../../apps/server/main.ts';
import {launch} from './browser.ts';
import type {Page} from 'playwright-core';

const click=(p:Page,name:string)=>p.getByRole('button',{name,exact:true}).click();
const field=(p:Page)=>p.locator('.photo-back textarea');
test('照片背面按账号分别写，冲突不覆盖，放弃、清除和删除同步', {timeout:40000},async t=>{
 const app=await boot({assets:await loadAssets()});
 const browser=await launch();
 t.after(async()=>{await browser.close();await app.cleanup()});
 const cookie=await app.login(app.accounts[0]);
 const path='room/album/'+crypto.randomUUID();
 const added=await app.call(path,{cookie,method:'PUT',contentType:'image/png',raw:await readFile('apps/web/public/favicon.png')});
 assert.equal(added.status,201);
 const errors:string[]=[];
 const [a,b,c]=await Promise.all([0,1,0].map(async (i,index)=>{
   const p=await browser.newPage({viewport:index===0?{width:320,height:540}:{width:390,height:844},isMobile:true,hasTouch:true});
   p.setDefaultTimeout(4500);
   p.on('pageerror',e=>errors.push(e.message));
   await p.goto(app.origin);
   await p.getByLabel('账号',{exact:true}).fill(app.accounts[i].login);
   await p.getByLabel('密码',{exact:true}).fill(app.accounts[i].password);
   await click(p,'登录');await click(p,'打开我们');await click(p,'双人相册');
   await p.getByRole('button',{name:/打开图片/}).click();
   const actions=p.locator('.viewer-album-actions');
   await actions.waitFor();
   assert.deepEqual(await actions.getByRole('button').allTextContents(),['翻到背面','从相册移除']);
   assert.ok(await actions.evaluate(el=>{
     const [flip,remove]=Array.from(el.querySelectorAll('button'),b=>b.getBoundingClientRect());
     return flip.left>=0 && remove.right<=innerWidth && remove.bottom<=innerHeight
       && flip.height>=44 && remove.height>=44 && (flip.right<=remove.left || flip.bottom<=remove.top);
   }));
   await click(p,'翻到背面');
   await field(p).waitFor();
   assert.equal(await p.getByRole('button',{name:'从相册移除'}).count(),0);
   return p;
 }));
 await field(c).fill('另一台手机的草稿');
 await field(a).fill('第一次一起看日落，海风吹乱了你的头发。');
 await click(a,'保存我的文字');
 await b.getByText('第一次一起看日落，海风吹乱了你的头发。',{exact:true}).waitFor();
 await c.getByText('继续编辑我的草稿').waitFor();
 assert.equal(await field(c).inputValue(),'另一台手机的草稿');
 await click(c,'使用已保存内容');
 await field(b).fill('我记得那天你牵着我的手，一直到天黑。');
 await click(b,'保存我的文字');
 await a.getByText('我记得那天你牵着我的手，一直到天黑。',{exact:true}).waitFor();
 await b.getByText('已收在照片背面。').waitFor();
 await b.waitForTimeout(420);
 for(const [p,name] of [[a,'mini'],[b,'day']] as const){
   assert.ok(await p.locator('.photo-back').evaluate(el=>el.scrollWidth<=el.clientWidth));
   if(process.env.NF_SHOTS)await p.screenshot({path:join(process.env.NF_SHOTS,'postcard-'+name+'.png')});
 }
 await field(b).fill('还没写完');
 await click(b,'翻回照片');
 await click(b,'继续写');
 assert.equal(await field(b).inputValue(),'还没写完');
 await field(b).fill('');
 await click(b,'清除我的文字');
 await click(b,'确认清除我的文字');
 await a.getByText('这里给 TA 留着。').waitFor();
 await click(b,'翻回照片');
 await click(b,'从相册移除');
 assert.equal(await b.getByRole('img',{name:'准备移除的照片'}).getAttribute('src'),'/api/'+path);
 await click(b,'确认移除');
 await b.getByText(/照片背面有文字/).waitFor();
 await click(b,'取消');
 assert.ok(await app.store().albumBack(path.split('/').at(-1)!));
 assert.equal(await b.locator('.nf-lib-images').getByRole('button',{name:/移除照片|从相册移除/}).count(),0);
 await b.getByRole('button',{name:/打开图片/}).click();
 await click(b,'从相册移除');
 await click(b,'确认移除');
 await click(b,'确认移除并清除注记');
 await a.locator('.image-viewer').waitFor({state:'detached'});
 assert.deepEqual(errors,[]);
});

test('照片背面弱网核对、迟到写回执、系统返回、来电及移出时仅留本机草稿', {timeout:40_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const id=crypto.randomUUID(), path='room/album/'+id;
  assert.equal((await app.call(path,{cookie:b,method:'PUT',contentType:'image/png',
    raw:await readFile('apps/web/public/favicon.png')})).status,201);
  const write=(cookie:string,text:string,revision:number)=>app.call(path+'/back',{cookie,method:'PUT',input:{text,revision}});
  assert.equal((await write(b,'仅另一人已保存的注记',0)).status,200);
  const p=await browser.newPage({viewport:{width:320,height:540},isMobile:true,hasTouch:true});
  const errors:string[]=[];
  p.on('pageerror',e=>errors.push(e.message));
  p.setDefaultTimeout(5_000);
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(p,'登录');await click(p,'打开我们');await click(p,'双人相册');
  await p.getByRole('button',{name:/打开图片/}).click();
  await click(p,'翻到背面');
  await field(p).waitFor();

  const held=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let puts=0;
  await p.route('**/api/room/album/*/back',async route=>{
    if(route.request().method()!=='PUT')return route.continue();
    puts++;
    if(puts===1)return route.abort('connectionreset');
    if(puts===4)await write(a,'并发写入的新版本',3);
    const response=await route.fetch();
    if(puts===2)return route.abort('connectionreset');
    if(puts===3){held.resolve();await release.promise;}
    await route.fulfill({response});
  });
  await field(p).fill('合成丢回执');
  await click(p,'保存我的文字');
  await p.getByText(/还没收到保存确认/).waitFor();
  assert.equal(await field(p).inputValue(),'合成丢回执');
  await click(p,'保存我的文字');
  await p.getByText('已收在照片背面。').waitFor();
  assert.equal(await p.getByText(/还没收到保存确认/).count(),0);
  assert.deepEqual((await app.store().albumBack(id))?.notes.a,{text:'合成丢回执',revision:1});
  await field(p).fill('写入但回执稍后到达');
  await click(p,'保存我的文字');
  try {
    await held.promise;
    assert.equal((await write(a,'另一台设备的新内容',2)).status,200);
    await p.waitForFunction(()=>document.querySelector('.photo-back textarea') instanceof HTMLTextAreaElement &&
      ((document.querySelector('.photo-back textarea') as HTMLTextAreaElement).value==='另一台设备的新内容' ||
      document.querySelector('.photo-back article:last-of-type')?.textContent?.includes('另一台设备的新内容')));
  } finally {release.resolve();}
  await p.waitForFunction(()=>!(document.querySelector('.photo-back textarea') as HTMLTextAreaElement)?.disabled);
  if(await p.getByText('使用已保存内容').count())await click(p,'使用已保存内容');
  assert.equal(await field(p).inputValue(),'另一台设备的新内容');
  assert.equal(await p.getByText('已收在照片背面。').count(),0);

  await field(p).fill('本机待确认修改');
  const conflict=p.waitForResponse(r=>r.url().endsWith('/back')&&r.request().method()==='PUT'&&r.status()===409);
  await click(p,'保存我的文字');
  await conflict;
  await p.getByText('并发写入的新版本',{exact:true}).waitFor();
  assert.equal(await field(p).inputValue(),'本机待确认修改');
  assert.equal(await p.getByRole('button',{name:'保存我的文字'}).isDisabled(),true);
  await click(p,'继续编辑我的草稿');
  assert.deepEqual((await app.store().albumBack(id))?.notes.a,{text:'并发写入的新版本',revision:4});
  await click(p,'保存我的文字');
  await p.getByText('已收在照片背面。').waitFor();
  assert.deepEqual((await app.store().albumBack(id))?.notes.a,{text:'本机待确认修改',revision:5});

  await field(p).fill('未保存的本机草稿');
  await p.goBack();
  await click(p,'继续写');
  assert.equal(await field(p).inputValue(),'未保存的本机草稿');
  const peer=app.connect(b);
  await peer.open();
  try {
    const callId=crypto.randomUUID();
    peer.send({type:'call.invite',callId,media:'audio'});
    await p.getByTestId('answer').waitFor();
    await p.locator('dialog[open]').waitFor({state:'detached'});
    await p.getByTestId('minimize-call').click();
    await field(p).waitFor();
    assert.equal(await field(p).inputValue(),'未保存的本机草稿');
    await p.locator('.image-viewer .photo-resume').click();
    await click(p,'拒绝');
    await peer.next(e=>e.type==='call.finished'&&e.callId===callId);
    await field(p).waitFor();
    assert.equal(await field(p).inputValue(),'未保存的本机草稿');
  } finally {await peer.close()}
  const request=await app.call(path,{cookie:b,method:'DELETE'});
  assert.equal(request.status,409);
  const {confirmation}=request.body as {confirmation:unknown};
  assert.equal((await app.call(path+'/with-notes',{cookie:b,method:'DELETE',input:confirmation})).status,200);
  await p.getByText('照片已移出相册，双方的注记已清除。').waitFor();
  assert.equal(await field(p).inputValue(),'未保存的本机草稿');
  assert.equal(await field(p).isEditable(),false);
  assert.equal(await p.locator('.image-viewer img,.image-viewer article,.image-viewer .primary').count(),0);
  assert.equal(await p.getByText('仅另一人已保存的注记').count(),0);
  await click(p,'舍弃草稿并关闭');
  await p.locator('.image-viewer').waitFor({state:'detached'});
  assert.equal(puts,5);
  assert.equal(await app.store().albumBack(id),undefined);
  assert.deepEqual(errors,[]);
});

test('相册第二页拒收错图回执，双方写注记保留筛选、分页与位置', {timeout:40_000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const raw=await readFile('apps/web/public/favicon.png');
  for(let i=0;i<52;i++) {
    assert.equal((await app.call('room/album/'+crypto.randomUUID(),{cookie:a,method:'PUT',contentType:'image/png',raw})).status,201);
  }
  const p=await browser.newPage({viewport:{width:390,height:710}});
  p.setDefaultTimeout(5_000);
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(p,'登录');await click(p,'打开我们');await click(p,'双人相册');
  await p.getByLabel('上传者').selectOption('a');
  await click(p,'加载更多');
  const photos=p.locator('.nf-lib-photo');
  const photo=photos.nth(51);
  await photo.click();
  const src=(await photo.locator('img').getAttribute('src'))!;
  const id=src.split('/').at(-1)!;
  const scroll=()=>p.locator('.page-scroll').evaluate(el=>el.scrollTop);
  const top=await scroll();
  assert.ok(top>0);
  let listReads=0;
  p.on('request',r=>{if(new URL(r.url()).pathname==='/api/room/album')listReads++});
  await p.route('**/api/room/album/*/back',async route=>{
    const response=await route.fetch();
    const json=await response.json();
    json.photo.id=crypto.randomUUID();
    json.notes.b.text='错图文字不能显示';
    await route.fulfill({response,json});
  },{times:1});
  await click(p,'翻到背面');
  await p.getByText('暂时看不到这张照片的背面。').waitFor();
  assert.equal(await p.getByText('错图文字不能显示').count(),0);
  assert.equal(await field(p).count(),0);
  await click(p,'重新读取');
  await field(p).fill('第二页我的注记');
  await click(p,'保存我的文字');
  await p.getByText('已收在照片背面。').waitFor();
  assert.equal((await app.call('room/album/'+id+'/back',{cookie:b,method:'PUT',input:{text:'第二页对方的注记',revision:0}})).status,200);
  await p.getByText('第二页对方的注记',{exact:true}).waitFor();
  await click(p,'翻回照片');await click(p,'关闭大图');
  assert.equal(await photos.count(),52);
  assert.equal(await p.getByLabel('上传者').inputValue(),'a');
  assert.ok(Math.abs(top-await scroll())<=2);
  assert.equal(listReads,0);
});

test('对方保存注记不打断拖动和批量选图，排列后文字按照片关联，回忆保持选择顺序', {timeout:40_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const cookie=await app.login(app.accounts[0]);
  const raw=await readFile('apps/web/public/favicon.png');
  for(let i=0;i<4;i++) {
    const result=await app.call('room/album/'+crypto.randomUUID(),{cookie,method:'PUT',contentType:'image/png',raw});
    assert.equal(result.status,201);
  }
  const [first,second,third,fourth]=(await app.store().albumPage()).photos;
  const errors:string[]=[];
  const enabled='.nf-lib-images[data-album-order-enabled] [data-order-id]';
  const [a,b]=await Promise.all(app.accounts.map(async (user,i)=>{
    const p=await browser.newPage({viewport:i?{width:390,height:740}:{width:1280,height:840},hasTouch:!!i});
    p.setDefaultTimeout(5000);
    p.on('pageerror',e=>errors.push(e.message));
    await p.goto(app.origin);
    await p.getByLabel('账号',{exact:true}).fill(user.login);
    await p.getByLabel('密码',{exact:true}).fill(user.password);
    await click(p,'登录');
    await p.locator('.timeline').waitFor();
    if(i)await click(p,'打开我们');
    await p.getByRole('button',{name:/^双人相册/}).first().click();
    await p.locator(enabled).nth(3).waitFor();
    return p;
  }));
  const tiles=a.locator(enabled);
  const center=async (index:number)=>{
    const box=await tiles.nth(index).boundingBox();
    assert.ok(box);
    return {x:box.x+box.width/2,y:box.y+box.height/2};
  };
  await b.locator(enabled).first().click();
  await click(b,'翻到背面');
  await field(b).fill('拖动中的注记');
  const source=await center(0), dest=await center(2);
  await a.mouse.move(source.x,source.y);
  await a.mouse.down();
  await a.mouse.move(dest.x,dest.y,{steps:6});
  await a.locator('[data-album-drag-target]').waitFor();
  const before=await app.store().sharedAlbumPage();
  await click(b,'保存我的文字');
  await b.getByText('已收在照片背面。').waitFor();
  await field(b).fill('排序时保留的草稿');
  assert.deepEqual(await app.store().sharedAlbumPage(),before);
  assert.equal(await a.locator('[data-album-drag-target]').getAttribute('data-order-id'),third.id);
  const refreshed=b.waitForResponse(r=>new URL(r.url()).pathname==='/api/room/album');
  await a.mouse.up();
  await refreshed;
  await a.waitForFunction(id=>document.querySelectorAll<HTMLElement>('[data-album-order-enabled] [data-order-id]')[2]?.dataset.orderId===id,first.id);
  const moved=await app.store().sharedAlbumPage();
  assert.notEqual(moved,'conflict');
  if (moved==='conflict')assert.fail();
  assert.deepEqual(moved.photos,[second,third,first,fourth]);
  assert.equal(await field(b).inputValue(),'排序时保留的草稿');
  await tiles.nth(2).click();
  await click(a,'翻到背面');
  await a.getByText('拖动中的注记',{exact:true}).waitFor();
  await click(a,'翻回照片');await click(a,'关闭大图');
  await click(a,'选择照片');
  const pick=a.getByRole('button',{name:/选择图片/});
  await pick.nth(2).click();
  await pick.nth(0).click();
  await a.getByText('已选 2/9 张').waitFor();
  await click(b,'保存我的文字');
  await b.getByText('已收在照片背面。').waitFor();
  assert.deepEqual(await app.store().sharedAlbumPage(),moved);
  assert.equal(await a.locator('[data-album-order-enabled],.image-viewer').count(),0);
  assert.equal(await pick.nth(2).getAttribute('aria-pressed'),'true');
  assert.equal(await pick.nth(0).getAttribute('aria-pressed'),'true');
  await click(a,'写回忆');
  await a.getByLabel('标题').fill('一起收藏的两张照片');
  await click(a,'保存回忆');
  await b.getByText(/一起收藏的两张照片/).waitFor();
  const [saved]=await app.store().moments();
  assert.deepEqual(saved.albumPhotoIds,[first.id,second.id]);
  assert.deepEqual((await app.store().albumBack(first.id))?.notes.b,{text:'排序时保留的草稿',revision:2});
  assert.equal((await app.store().albumBack(second.id))?.notes.b.text,'');
  assert.equal((await app.store().history(null,null)).messages.length,0);
  assert.deepEqual(errors,[]);
});

test('只有相册大图正面能申请移除，放大和返回不误删，带文字移除丢回执只查一次', {timeout:30_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const cookie=await app.login(app.accounts[1]);
  const id=crypto.randomUUID(), path='room/album/'+id;
  assert.equal((await app.call(path,{cookie,method:'PUT',contentType:'image/png',
    raw:await readFile('apps/web/public/favicon.png')})).status,201);
  assert.equal((await app.call(path+'/back',{cookie,method:'PUT',input:{revision:0,text:'对方的合成记录'}})).status,200);
  const p=await browser.newPage({viewport:{width:320,height:540},hasTouch:true,isMobile:true});
  p.setDefaultTimeout(5000);
  const deletes:string[]=[];
  p.on('request',r=>{if(r.method()==='DELETE')deletes.push(new URL(r.url()).pathname)});
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(p,'登录');await click(p,'打开我们');await click(p,'双人相册');
  const tile=p.getByRole('button',{name:/打开图片/});
  await tile.waitFor();
  await p.getByLabel('选取相册照片').setInputFiles('apps/web/public/favicon.png');
  await click(p,'预览 favicon.png');
  await p.locator('.image-viewer[open]').waitFor();
  assert.equal(await p.getByRole('button',{name:/从相册移除|翻到背面/}).count(),0);
  await click(p,'关闭大图');await click(p,'取消此图');
  await tile.click();
  await click(p,'放大图片');
  await click(p,'还原图片');
  await p.goBack();
  await p.locator('.image-viewer').waitFor({state:'detached'});
  assert.deepEqual(deletes,[]);
  await tile.click();await click(p,'从相册移除');
  const warn=p.getByRole('region',{name:'确认移除照片'});
  await warn.waitFor();
  assert.deepEqual(deletes,[]);
  await click(p,'确认移除');
  await warn.getByText(/照片背面有文字/).waitFor();
  assert.deepEqual(deletes,['/api/'+path]);
  assert.equal((await app.store().albumBack(id))?.notes.b.text,'对方的合成记录');
  let checks=0;
  await p.route('**/api/room/album/*/with-notes',async route=>{
    assert.equal((await route.fetch()).status(),200);
    await route.abort('connectionreset');
  });
  p.on('request',r=>{if(r.url().endsWith('/api/room/album/active'))checks++});
  await click(p,'确认移除并清除注记');
  await p.getByText('已从双人相册移除。',{exact:true}).waitFor();
  assert.deepEqual(deletes,['/api/'+path,'/api/'+path+'/with-notes']);
  assert.equal(checks,1);
  assert.equal(await app.store().albumBack(id),undefined);
});

test('移除确认遇到任一端改字、换会话、旧回执或断网都重新核对，不重放旧确认', {timeout:40_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const id=crypto.randomUUID(), path='room/album/'+id;
  assert.equal((await app.call(path,{cookie:b,method:'PUT',contentType:'image/png',
    raw:await readFile('apps/web/public/favicon.png')})).status,201);
  const write=async(cookie:string,text:string,revision:number)=>{
    assert.equal((await app.call(path+'/back',{cookie,method:'PUT',input:{text,revision}})).status,200);
  };
  await write(b,'对方原来的文字',0);
  const p=await browser.newPage({viewport:{width:390,height:720}});
  p.setDefaultTimeout(5000);
  const sent:Array<{revisionA:number; revisionB:number}>=[];
  p.on('request',r=>{
    if(r.method()==='DELETE' && r.url().endsWith('/with-notes')){
      const body=r.postDataJSON();
      sent.push({revisionA:body?.revisionA,revisionB:body?.revisionB});
    }
  });
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(p,'登录');await click(p,'打开我们');await click(p,'双人相册');
  const tile=p.getByRole('button',{name:/打开图片/});
  const second=p.getByRole('button',{name:'确认移除并清除注记',exact:true});
  const prepare=async()=>{
    await tile.click();
    await click(p,'从相册移除');
    await click(p,'确认移除');
  };
  const review=async()=>{
    await p.getByText(/移除确认已失效/).waitFor();
    assert.equal(await second.count(),0);
    assert.equal(await p.getByRole('region',{name:'确认移除照片'}).count(),0);
  };
  await prepare();
  await second.waitFor();
  await write(b,'对方后来写下的文字',1);
  await second.click();
  await review();
  assert.deepEqual(sent,[{revisionA:0,revisionB:1}]);
  await tile.click();await click(p,'翻到背面');
  await p.getByText('对方后来写下的文字',{exact:true}).waitFor();
  await click(p,'翻回照片');await click(p,'从相册移除');await click(p,'确认移除');
  await second.waitFor();
  await write(a,'我的另一台设备',0);
  await second.click();
  await review();
  assert.deepEqual((await app.store().albumBack(id))?.notes,{
    a:{text:'我的另一台设备',revision:1},b:{text:'对方后来写下的文字',revision:2},
  });
  assert.equal(sent.length,2);
  await prepare();await second.waitFor();
  // A second login has replaced the cookie while this tab was asleep.
  await p.context().clearCookies();
  const loginStatus=await p.evaluate(async user=>(await fetch('/api/session',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(user),
  })).status,app.accounts[0]);
  assert.equal(loginStatus,200);
  await second.click();
  await review();
  assert.equal(sent.length,3);
  await prepare();await second.waitFor();
  await click(p,'取消');
  assert.equal(sent.length,3);
  await p.route('**/api/'+path,route=>route.request().method()==='DELETE'
    ? route.fulfill({status:409,json:{error:'notes_confirmation_required'}}):route.continue());
  await prepare();
  await review();
  await p.unroute('**/api/'+path);
  assert.equal(sent.length,3);
  await prepare();await second.waitFor();
  await p.route('**/api/'+path+'/with-notes',route=>route.abort('connectionreset'),{times:1});
  await second.click();
  await p.getByText('还未确认移除，请联网后查看相册。').waitFor();
  assert.equal(await second.count(),0);
  assert.equal(sent.length,4);
  assert.equal((await app.store().albumBack(id))?.notes.a.text,'我的另一台设备');
  await prepare();await second.click();
  await p.getByText('已从双人相册移除。',{exact:true}).waitFor();
  assert.equal(sent.length,5);
  assert.deepEqual(sent.at(-1),{revisionA:1,revisionB:2});
  assert.equal(await app.store().albumBack(id),undefined);
});

test('首次确认连续点击不能代替清除双方注记的第二次确认', {timeout:20_000},async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const cookie=await app.login(app.accounts[1]);
  const id=crypto.randomUUID(), path='room/album/'+id;
  assert.equal((await app.call(path,{cookie,method:'PUT',contentType:'image/png',
    raw:await readFile('apps/web/public/favicon.png')})).status,201);
  assert.equal((await app.call(path+'/back',{cookie,method:'PUT',
    input:{text:'连点时应保留的注记',revision:0}})).status,200);
  const p=await browser.newPage({viewport:{width:1280,height:850}});
  p.setDefaultTimeout(4500);
  let attempts=0;
  p.on('request',r=>{
    if(r.method()==='DELETE' && r.url().endsWith('/with-notes')) attempts++;
  });
  await p.goto(app.origin);
  await p.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await p.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await click(p,'登录');
  await p.getByRole('button',{name:/^双人相册/}).first().click();
  await p.getByRole('button',{name:/打开图片/}).click();
  await click(p,'从相册移除');
  await p.getByRole('button',{name:'确认移除',exact:true}).dblclick({delay:150});
  await p.waitForTimeout(600);
  assert.equal(attempts,0);
  assert.equal((await app.store().albumBack(id))?.notes.b.text,'连点时应保留的注记');
  await click(p,'确认移除并清除注记');
  await p.getByText('相册还没有照片。').waitFor();
  assert.equal(attempts,1);
});
