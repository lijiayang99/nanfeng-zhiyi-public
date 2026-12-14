import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import type { Page, Route } from 'playwright-core';
import { loadAssets } from '../../apps/server/main.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

const originalScope='a'.repeat(43);
const nextScope='z'.repeat(43);
const chunkBytes=1024*1024;
const sha=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const button=(page:Page,name:string)=>page.getByRole('button',{name,exact:true});
const field=(page:Page)=>page.getByRole('textbox',{name:'消息',exact:true});
const dialog=(page:Page)=>page.getByRole('dialog',{name:'待发送短片'});

type Seen = {method:string;tail:string;scope:string;requestId?:string;member:string};
type Ticket = {id:string;requestId:string;offset:number;state:'waiting'|'sent'|'cancelled'|'recalled'};
type Hooks = {
  expired?:boolean;
  append?:(route:Route,proceed:()=>Promise<void>)=>Promise<void>;
  submit?:(route:Route,ticket:Ticket,proceed:()=>Promise<void>)=>Promise<void>;
  cancel?:(route:Route,ticket:Ticket)=>Promise<void>;
};

async function fixture(t:TestContext,enabled=true,format:'mp4'|'mov'='mp4') {
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup();});
  const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:320,height:680}});
  page.setDefaultTimeout(6500);
  const file=join(app.dir,'synthetic.'+format);
  execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=8',
    '-c:v','libx264','-preset','ultrafast','-crf','14','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart',file],
  {timeout:15_000});
  const bytes=await readFile(file);
  assert.ok(bytes.length>chunkBytes);
  const seen:Seen[]=[];
  const hooks:Hooks={};
  let scope=enabled?originalScope:undefined;
  const root='/api/room/video-uploads';
  let ticket:Ticket|undefined;
  function json(route:Route,value:unknown,status=200){return route.fulfill({status,json:value});}
  function receipt(row:Ticket){
    const {state,id,requestId}=row;
    return state==='sent'?{state,id,requestId,seq:1}:{state,id,requestId};
  }
  for(const path of ['/api/room','/api/session/resume']) await page.route(app.origin+path,async route=>{
    const response=await route.fetch();
    if(!response.ok())return route.fulfill({response});
    return route.fulfill({response,json:{...await response.json(),videoScope:scope}});
  });
  await page.route(app.origin+root+'**',async route=>{
    const req=route.request(), method=req.method(), tail=new URL(req.url()).pathname.slice(root.length);
    const headers=req.headers();
    const proof=headers['x-nf-video-scope'], member=headers['x-nf-member'];
    const requestId=headers['x-nf-video-request-id'];
    seen.push({method,tail,scope:proof,requestId,member});
    if(proof!==scope||member!=='a')return json(route,{error:'unauthorized'},401);
    const progress=(row:Ticket)=>json(route,{id:row.id,offset:row.offset,bytes:bytes.length,expiresAt:Date.now()+90000,
      ready:row.offset===bytes.length});
    if(!tail&&method==='POST'){
      const input=req.postDataJSON();
      assert.match(input.requestId,/^[a-f0-9-]{36}$/);
      assert.equal(input.bytes,bytes.length);
      assert.equal(input.sha256,sha(bytes));
      ticket??={id:randomUUID(),requestId:input.requestId,offset:0,state:'waiting'};
      assert.equal(input.requestId,ticket.requestId);
      return progress(ticket);
    }
    if(!ticket)return json(route,{error:'not_found'},404);
    const current=ticket;
    assert.ok(tail.startsWith('/'+current.id));
    if(method==='DELETE' || tail.endsWith('/send')) {
      assert.equal(requestId,current.requestId);
      assert.equal(req.postData(),null);
    }
    if(method==='GET'&&hooks.expired)return json(route,{error:'gone'},410);
    if(method==='GET')return tail.endsWith('/send')?json(route,receipt(current)):progress(current);
    if(method==='PUT'){
      const offset=Number(tail.split('/').at(-1)), part=req.postDataBuffer()!;
      assert.equal(offset,current.offset);
      assert.equal(headers['x-nf-video-chunk-sha256'],sha(part));
      assert.deepEqual(part,bytes.subarray(offset,offset+chunkBytes));
      const proceed=async()=>{current.offset+=part.length;await progress(current);};
      return hooks.append?hooks.append(route,proceed):proceed();
    }
    if(method==='DELETE') {
      if(hooks.cancel)return hooks.cancel(route,current);
      current.state='cancelled';
      return route.fulfill({status:204});
    }
    assert.equal(method,'POST');
    assert.equal(tail,'/'+current.id+'/send');
    assert.equal(current.offset,bytes.length);
    const proceed=async()=>{current.state='sent';await json(route,receipt(current));};
    return hooks.submit?hooks.submit(route,current,proceed):proceed();
  });
  async function signIn(member:0|1=0) {
    assert.equal((await page.request.post(app.origin+'/api/session',{
      headers:{Origin:app.origin},data:{...app.accounts[member],remember:false},
    })).status(),200);
  }
  async function visit() {
    await signIn();
    await page.goto(app.origin);
    await page.getByRole('status').filter({hasText:/已连接|不在线/}).waitFor();
  }
  async function choose(background=false) {
    await button(page,'更多功能').click();
    const chooser=page.waitForEvent('filechooser');
    await button(page,'选择短片').click();
    const picker=await chooser;
    if(background) await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
    await picker.setFiles(file);
    if(background) {
      assert.equal(await dialog(page).count(),0);
      await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    }
    await dialog(page).waitFor();
    await page.waitForFunction(()=>{
      const el=document.querySelector<HTMLVideoElement>('.clip-draft-preview video');
      return el?.videoWidth===640 && el.duration>=7.9 && el.readyState>=2;
    });
  }
  const mediaRequests=()=>seen.filter(req=>req.method==='PUT');
  const post=()=>seen.filter(req=>req.method==='POST' && req.tail.endsWith('/send'));
  return {app,page,visit,choose,signIn,hooks,seen,bytes,mediaRequests,post,switchScope:()=>{scope=nextScope;}};
}

test('无授权入口关闭，有授权时本机预览、分片进度和处理重试保留原号及文字稿', {timeout:45_000}, async t=>{
  const old=await fixture(t,false);
  await old.visit();
  await button(old.page,'更多功能').click();
  assert.equal(await button(old.page,'选择短片').count(),0);
  assert.equal(old.seen.length,0);

  const {page,visit,choose,seen,hooks,mediaRequests,post}=await fixture(t);
  await visit();
  await field(page).fill('保留这段没有发送的文字');
  await choose(true);
  const previousPlayer=await dialog(page).locator('video').elementHandle();
  assert.ok(previousPlayer);
  assert.equal(seen.length,0);
  const start=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  hooks.append=async(route,proceed)=>{
    if(mediaRequests().length===1){start.resolve();await release.promise;}
    if(mediaRequests().length===2) await route.fulfill({status:503,json:{error:'busy'}});
    else await proceed();
  };
  let fail=true;
  hooks.submit=async(route,_ticket,proceed)=>{
    if(fail){fail=false;await route.fulfill({status:503,json:{error:'busy'}});}
    else await proceed();
  };
  await button(page,'发送短片').click();
  await start.promise;
  await page.getByRole('progressbar',{name:'短片上传进度'}).waitFor();
  assert.equal(await dialog(page).locator('video').count(),0);
  release.resolve();
  await page.getByText('短片上传未完成，可以按已确认的位置重试。',{exact:true}).waitFor();
  await previousPlayer.evaluate(video=>video.dispatchEvent(new Event('error')));
  await button(page,'重试发送').click();
  await page.getByText('短片暂时未确认，稍后可重试。',{exact:true}).waitFor();
  const parts=mediaRequests().length;
  assert.ok(parts>=3);
  assert.equal(mediaRequests().filter(req=>req.tail.endsWith('/parts/0')).length,1);
  assert.ok(seen.some(req=>req.method==='GET'&&!req.tail.endsWith('/send')));
  assert.equal(post().length,1);
  await button(page,'重试发送').click();
  await page.getByText('短片已发送。',{exact:true}).waitFor();
  assert.equal(mediaRequests().length,parts);
  assert.deepEqual(post()[0],post()[1]);
  assert.equal(seen.filter(req=>req.method==='POST'&&!req.tail).length,1);
  assert.ok(seen.every(entry=>entry.scope===originalScope&&entry.member==='a'));
  assert.equal(await field(page).inputValue(),'保留这段没有发送的文字');
  await button(page,'查看短片消息').waitFor();
});

test('成片回执丢失按原号查询，发送领先取消时不能报告已取消', {timeout:45_000}, async t=>{
  const direct=await fixture(t);
  direct.hooks.submit=async(route,ticket)=>{ticket.state='sent';await route.abort('failed');};
  await direct.visit();
  await direct.choose();
  await button(direct.page,'发送短片').click();
  await direct.page.getByText('短片已发送。',{exact:true}).waitFor();
  assert.equal(direct.post().length,1);
  const get=direct.seen.find(req=>req.method==='GET'&&req.tail.endsWith('/send'));
  assert.equal(get?.requestId,direct.post()[0].requestId);

  const race=await fixture(t);
  const posted=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  race.hooks.submit=async(route,ticket)=>{
    ticket.state='sent';
    posted.resolve();
    await release.promise;
    await route.fulfill({status:200,json:{state:'sent',id:ticket.id,requestId:ticket.requestId,seq:1}}).catch(()=>undefined);
  };
  race.hooks.cancel=async(route)=>route.fulfill({status:409,json:{error:'conflict'}});
  await race.visit();
  await race.choose();
  await button(race.page,'发送短片').click();
  await posted.promise;
  await button(race.page,'取消发送').click();
  await race.page.getByText('短片已发送。',{exact:true}).waitFor();
  assert.equal(await race.page.getByText('已取消短片发送。',{exact:true}).count(),0);
  assert.equal(race.seen.find(req=>req.method==='DELETE')?.requestId,race.post()[0].requestId);
  release.resolve();
});

test('来电保护预览，分片可权威取消，同成员换登录阻断迟到发送', {timeout:45_000}, async t=>{
  const {app,page,visit,choose,hooks,seen,post}=await fixture(t);
  await visit();
  await choose();
  const video=dialog(page).locator('video');
  await video.evaluate(el=>{
    (window as Window & {heldPreview?: HTMLVideoElement}).heldPreview=el as HTMLVideoElement;
  });
  const call=app.connect(await app.login(app.accounts[1]));
  t.after(()=>call.ws.terminate());
  await call.open();
  const callId=randomUUID();
  call.send({type:'call.invite',callId,media:'audio'});
  await button(page,'拒绝').waitFor();
  await dialog(page).waitFor({state:'detached'});
  await page.waitForFunction(()=>{
    const el=(window as Window & {heldPreview?:HTMLVideoElement}).heldPreview;
    return el?.paused&&!el.hasAttribute('src')&&!el.buffered.length;
  });
  assert.equal(seen.length,0);
  await button(page,'拒绝').click();
  await button(page,'继续处理短片').click();
  const arrived=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  hooks.append=async(_route,proceed)=>{
    arrived.resolve();await release.promise;
    await proceed().catch(()=>undefined);
  };
  await button(page,'发送短片').click();
  await arrived.promise;
  await button(page,'取消发送').click();
  await page.getByText('已取消短片发送。',{exact:true}).waitFor();
  assert.equal(post().length,0);
  assert.equal(seen.filter(req=>req.method==='DELETE').length,1);
  release.resolve();

  // Reload the real login page for an independent attempt and pause a final request
  // while the old page's same member receives a different original login scope.
  const replace=await fixture(t);
  await replace.visit();
  await replace.choose();
  const sent=Promise.withResolvers<void>(), late=Promise.withResolvers<void>();
  t.after(()=>late.resolve());
  replace.hooks.submit=async(route,_ticket,proceed)=>{
    sent.resolve();await late.promise;
    if (!route.request().failure()) await proceed().catch(()=>undefined);
  };
  await button(replace.page,'发送短片').click();
  await sent.promise;
  await replace.page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await dialog(replace.page).waitFor({state:'detached'});
  replace.switchScope();
  await replace.signIn();
  await replace.page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await button(replace.page,'登录').waitFor();
  late.resolve();
  assert.equal(replace.post().length,1);
  assert.ok(replace.seen.every(req=>req.scope===originalScope));
  assert.equal(await replace.page.getByText('短片已发送。',{exact:true}).count(),0);
  assert.equal(await replace.page.getByText('继续处理短片',{exact:true}).count(),0);
});

test('丢失取消回执按原请求核对，暂存到期时保留不确定提示并允许重选',{timeout:35_000},async t=>{
  for(const expired of [false,true]){
    const {hooks,visit,choose,page,seen}=await fixture(t);
    hooks.expired=expired;
    hooks.submit=async route=>route.fulfill({status:503,json:{error:'busy'}});
    hooks.cancel=async(route,ticket)=>{
      ticket.state='cancelled';
      await route.abort('failed');
    };
    await visit();
    await choose();
    await button(page,'发送短片').click();
    await button(page,'重试发送').waitFor();
    await button(page,'取消发送').click();
    if(expired){
      await button(page,'结束等待').click();
      await page.getByText('已结束等待，取消结果未确认。',{exact:true}).waitFor();
      assert.equal(await page.getByText('已取消短片发送。',{exact:true}).count(),0);
    }else{
      await page.getByText('已取消短片发送。',{exact:true}).waitFor();
    }
    assert.equal(seen.filter(req=>req.method==='DELETE').length,1);
    assert.equal(seen.filter(req=>req.method==='GET'&&req.tail.endsWith('/send')).length,1);
    await choose();
    await button(page,'移除短片').click();
  }
});

test('标准 H.264 MOV 可本机预览，确认后才按原始字节上传', {timeout:25_000}, async t=>{
  const {visit,page,choose,seen,mediaRequests,post}=await fixture(t,true,'mov');
  await visit();
  await choose();
  assert.equal(seen.length,0);
  await button(page,'发送短片').click();
  await page.getByText('短片已发送。',{exact:true}).waitFor();
  assert.ok(mediaRequests().length>=2);
  assert.equal(post().length,1);
});

test('文件名、MIME 和容器必须一致，无法预览的短片不会发送', {timeout:30_000},async t=>{
  const {visit,page,bytes,seen}=await fixture(t,true,'mov');
  await visit();
  async function pick(name:string,mimeType:string,buffer:Buffer) {
    await button(page,'更多功能').click();
    const choosing=page.waitForEvent('filechooser');
    await button(page,'选择短片').click();
    await (await choosing).setFiles({name,mimeType,buffer});
  }
  await pick('wrong-type.mov','video/mp4',bytes);
  await page.getByText('文件名与文件类型不一致，请选择原始 MOV 或 MP4 短片。',{exact:true}).waitFor();
  assert.equal(await dialog(page).count(),0);
  assert.equal(seen.length,0);

  await pick('wrong-container.mp4','video/mp4',bytes);
  await dialog(page).waitFor();
  await button(page,'发送短片').click();
  await dialog(page).getByText(/短片的格式或文件内容不符合要求/).waitFor();
  assert.equal(seen.length,0);
  await button(page,'移除短片').click();

  await pick('broken.mov','video/quicktime',Buffer.from('invalid synthetic clip'));
  await dialog(page).getByText(/此浏览器无法预览这段短片/).waitFor();
  assert.equal(await button(page,'发送短片').count(),0);
  assert.equal(seen.length,0);
});

test('合成 HEVC 短片按当前浏览器实际解码能力显示预览或提示', {timeout:25_000},async t=>{
  const encoders=execFileSync('/usr/bin/ffmpeg',['-hide_banner','-encoders'],{encoding:'utf8',timeout:5000});
  if (!/\blibx265\b/.test(encoders)) {t.skip('本机 FFmpeg 缺少 HEVC 合成编码器');return;}
  const {app,page,visit,seen}=await fixture(t);
  const file=join(app.dir,'synthetic-hevc.mov');
  execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:size=160x96:r=12:d=1',
    '-c:v','libx265','-pix_fmt','yuv420p','-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709',
    '-x265-params','pools=none:frame-threads=1:log-level=error','-tag:v','hvc1','-movflags','+faststart',file],{timeout:12_000});
  await visit();
  await button(page,'更多功能').click();
  const choosing=page.waitForEvent('filechooser');
  await button(page,'选择短片').click();
  await (await choosing).setFiles({name:'synthetic-hevc.mov',mimeType:'video/quicktime',buffer:await readFile(file)});
  await dialog(page).waitFor();
  const observed=await page.waitForFunction(()=>{
    const video=document.querySelector<HTMLVideoElement>('.clip-draft-preview video');
    if (video?.error) return 'unsupported';
    if (video?.videoWidth===160&&video.readyState>=2) return 'decoded';
  });
  if (await observed.jsonValue()==='unsupported') {
    await dialog(page).getByText(/此浏览器无法预览这段短片/).waitFor();
    assert.equal(await button(page,'发送短片').count(),0);
    t.diagnostic('本机 Chromium 未解码 HEVC，此分支仅验证提示与禁发');
  } else {
    await button(page,'发送短片').click({trial:true});
    t.diagnostic('本机 Chromium 已解码合成 HEVC 首帧，未上传');
  }
  assert.equal(seen.length,0);
});

test('只读到元数据不能发送，重新打开须再次预览，之后的解码失败会撤销发送', {timeout:25_000},async t=>{
  const {page,visit,choose,seen}=await fixture(t,true,'mov');
  await page.addInitScript(()=>{
    function holdFrame(event:Event) {
      if (event.target instanceof HTMLVideoElement && event.target.closest('.clip-draft-preview') &&
          !document.documentElement.hasAttribute('data-nf-test-frame')) event.stopImmediatePropagation();
    }
    window.addEventListener('loadeddata',holdFrame,true);
    window.addEventListener('playing',holdFrame,true);
  });
  const send=button(page,'发送短片');
  const video=dialog(page).locator('video');
  async function metadataOnly() {
    await dialog(page).getByText('点按播放器预览后可发送。',{exact:true}).waitFor();
    assert.equal(await send.isDisabled(),true);
  }
  async function allowFrame() {
    await page.waitForFunction(()=>(document.querySelector<HTMLVideoElement>('.clip-draft-preview video')?.readyState??0)>=2);
    await video.evaluate(element=>{
      document.documentElement.setAttribute('data-nf-test-frame','');
      element.dispatchEvent(new Event('loadeddata'));
    });
    await send.click({trial:true});
  }

  await visit();
  await choose();
  await metadataOnly();
  await allowFrame();
  await button(page,'收起短片').click();
  await page.evaluate(()=>document.documentElement.removeAttribute('data-nf-test-frame'));
  await button(page,'继续处理短片').click();
  await metadataOnly();
  await allowFrame();
  await video.evaluate(element=>element.dispatchEvent(new Event('error')));
  await dialog(page).getByText(/此浏览器无法预览这段短片/).waitFor();
  assert.equal(await send.count(),0);
  await button(page,'收起短片').click();
  await button(page,'继续处理短片').click();
  assert.equal(await send.count(),0);
  assert.equal(seen.length,0);
});

test('恢复立即重试等待中断的本机读取结束，只启动一次上传', {timeout:25_000}, async t=>{
  const {page,visit,choose,post,seen}=await fixture(t);
  await page.addInitScript(()=>{
    const read=File.prototype.arrayBuffer;
    let first=true;
    File.prototype.arrayBuffer=async function(){
      if(first&&this.name==='synthetic.mp4'){
        first=false;
        document.documentElement.dataset.clipReading='true';
        await new Promise<void>(resolve=>window.addEventListener('nf-test-release-file',()=>resolve(),{once:true}));
      }
      return read.call(this);
    };
  });
  await visit();
  await choose();
  await button(page,'发送短片').click();
  await page.locator('html[data-clip-reading=true]').waitFor();
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
  await dialog(page).waitFor({state:'detached'});
  await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
  await button(page,'继续处理短片').click();
  await button(page,'重试发送').click();
  await page.evaluate(()=>window.dispatchEvent(new Event('nf-test-release-file')));
  await page.getByText('短片已发送。',{exact:true}).waitFor();
  assert.equal(seen.filter(req=>req.method==='POST'&&!req.tail).length,1);
  assert.equal(post().length,1);
});

test('离线取消冻结短片，联网后只核对原取消，不重新发送', {timeout:30_000}, async t=>{
  const {page,visit,choose,hooks,post,seen}=await fixture(t);
  await page.addInitScript(()=>{
    const sockets:WebSocket[]=[];
    const Socket=window.WebSocket;
    window.WebSocket=class extends Socket {
      constructor(url:string|URL,protocols?:string|string[]){
        super(url,protocols);
        sockets.push(this);
      }
    };
    window.addEventListener('nf-test-close-socket',()=>sockets.at(-1)?.close());
  });
  await visit();
  await field(page).fill('离线时保留这句');
  await choose();
  const started=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  hooks.append=async(_route,proceed)=>{
    started.resolve();
    await release.promise;
    await proceed().catch(()=>undefined);
  };
  await button(page,'发送短片').click();
  await started.promise;
  await page.context().setOffline(true);
  await page.evaluate(()=>window.dispatchEvent(new Event('nf-test-close-socket')));
  await page.getByRole('status').filter({hasText:'正在重连'}).waitFor();
  assert.equal(await button(page,'取消发送').isEnabled(),true,'离线也应接受停止续发的决定');
  await button(page,'取消发送').click();
  await page.getByText('尚未收到取消回执。',{exact:true}).waitFor();
  assert.equal(seen.filter(req=>req.method==='DELETE').length,0);
  release.resolve();
  await page.context().setOffline(false);
  await page.getByRole('status').filter({hasText:/已连接|不在线/}).waitFor();
  await button(page,'重试取消').click();
  await page.getByText('已取消短片发送。',{exact:true}).waitFor();
  assert.equal(seen.filter(req=>req.method==='DELETE').length,1);
  assert.equal(post().length,0);
  assert.equal(await field(page).inputValue(),'离线时保留这句');
});

test('手机竖横屏仍可操作输入和短片入口，超出体积或时长不上传', {timeout:30_000}, async t=>{
  const {app,page,visit,choose,seen}=await fixture(t);
  await visit();
  const draft='手机窄屏保留的合成草稿';
  await field(page).fill(draft);
  for(const [width,height] of [[320,680],[360,640],[568,260],[720,225],[844,390]]){
    await page.setViewportSize({width,height});
    await page.waitForFunction(h=>Math.abs(document.querySelector('.room')!.clientHeight-h)<2,height);
    const input=await field(page).boundingBox();
    assert.ok(input&&input.width>=48&&input.y>=0&&input.y+input.height<=height+1,
      '输入框在 '+width+'×'+height+' 完整可见 '+JSON.stringify(input));
    await button(page,'更多功能').click();
    const choice=await button(page,'选择短片').boundingBox();
    assert.ok(choice&&choice.x>=0&&choice.x+choice.width<=width+1&&choice.y>=0&&choice.y+choice.height<=height+1,
      '短片入口在 '+width+'×'+height+' 完整可见 '+JSON.stringify(choice));
    await button(page,'更多功能').click();
    assert.equal(await field(page).inputValue(),draft);
  }
  await page.setViewportSize({width:568,height:260});
  await page.waitForFunction(()=>Math.abs(document.querySelector('.room')!.clientHeight-260)<2);
  await choose();
  const send=await button(page,'发送短片').boundingBox();
  const sheet=await dialog(page).boundingBox();
  assert.ok(send&&send.y>=0&&send.y+send.height<=260,
    '短片发送按钮在横屏完整可见 '+JSON.stringify({send,sheet}));
  await button(page,'移除短片').click();

  async function setFile(file:string|{name:string;mimeType:string;buffer:Buffer}) {
    await button(page,'更多功能').click();
    const chooser=page.waitForEvent('filechooser');
    await button(page,'选择短片').click();
    await (await chooser).setFiles(file);
  }
  await setFile({name:'too-large.mp4',mimeType:'video/mp4',buffer:Buffer.alloc(24*chunkBytes+1)});
  await page.getByText('请选择 24 MB 以内的 MOV 或 MP4 短片。',{exact:true}).waitFor();
  assert.equal(await dialog(page).count(),0);
  const long=join(app.dir,'too-long.mp4');
  execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:size=64x112:r=12:d=31',
    '-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart',long],{timeout:15_000});
  await setFile(long);
  await page.getByText('短片最多 30 秒，请裁剪后重新选择。',{exact:true}).waitFor();
  assert.equal(await button(page,'发送短片').count(),0);
  await button(page,'移除短片').click();
  assert.equal(seen.length,0);
  assert.equal(await field(page).inputValue(),draft);
});

test('文字草稿展开工具后只保留一个关闭图标，关闭不发送，点纸飞机才发送', {timeout:25_000},async t=>{
  const {page,visit,seen}=await fixture(t);
  await visit();
  const draft='还没写完的合成草稿';
  const tools=button(page,'更多功能'),send=button(page,'发送');
  const icon=(control:typeof tools)=>control.locator('svg').innerHTML();
  let posts=0;
  page.on('request',req=>{
    if(req.method()==='POST'&&new URL(req.url()).pathname==='/api/room/messages') posts++;
  });
  await tools.tap();
  const close=await icon(tools);
  assert.ok(close);
  await tools.tap();
  await field(page).fill(draft);
  const plane=await icon(send);
  assert.ok(plane && plane!==close);
  for(const [width,height] of [[320,680],[390,844],[720,330],[1180,820]]){
    await page.setViewportSize({width,height});
    await tools.tap();
    await button(page,'选择短片').waitFor();
    assert.equal(await icon(tools),close);
    assert.equal(await icon(send),plane,'展开工具时发送键始终显示纸飞机');
    await tools.tap();
    await button(page,'选择短片').waitFor({state:'hidden'});
    assert.equal(await field(page).inputValue(),draft);
    assert.equal(posts,0);
  }
  await tools.tap();
  await send.tap();
  await page.locator('#msg-1 p').filter({hasText:draft}).waitFor();
  assert.equal(await field(page).inputValue(),'');
  assert.equal(posts,1);
  assert.equal(seen.length,0);
});
