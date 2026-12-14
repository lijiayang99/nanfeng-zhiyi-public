import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir,mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './helpers.ts';
import {connectVideoDaemon} from '../apps/server/video/daemon.ts';
import {loadAssets} from '../apps/server/main.ts';
import {launch} from './e2e/browser.ts';
import type {Page} from 'playwright-core';
const button=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
for(const format of ['mp4','mov'])test(format+' 两台窄屏真实发送、独立服务转码、跨端播放和撤回',{timeout:45000},async t=>{
 const root=await mkdtemp(join(tmpdir(),'nf-http-'));
 const [staging,work,pending,sockets]=['s','w','p','r'].map(name=>join(root,name));
 for(const d of [staging,work,pending,sockets])await mkdir(d,{mode:0o700});
 const socket=join(sockets,'v');
 const daemon=connectVideoDaemon(socket);
 const browser=await launch();
 const app=await boot({assets:await loadAssets(),delivery:{pending,daemon}});
 const proc=spawn(process.execPath,[resolve(process.env.NF_TEST_CLIP_RUNTIME?process.env.NF_TEST_CLIP_RUNTIME+'/apps/server/video/daemon-service.js':'apps/server/video/daemon-service.ts'),app.dir,staging,work,pending,socket],
  {cwd:root,env:{PATH:'/usr/bin',LANG:'C',TMPDIR:root,HOME:root},stdio:['ignore','pipe','ignore']});
 const closed=once(proc,'close');
 t.after(async()=>{
   await browser.close();
   await app.cleanup();
   if(proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGTERM');
   await closed;
   await rm(root,{recursive:true});
 });
 assert.equal(await Promise.race([closed.then(()=>''),once(proc.stdout,'data').then(([data])=>String(data).trim())]),'Video daemon ready.');
 const sample=join(root,'synthetic.'+format);
 execFileSync('/usr/bin/ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=640x360:r=24:d=6',
   '-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=6','-c:v','libx264','-preset','ultrafast',
   '-threads','1','-c:a','aac',sample],{timeout:15000});
 async function phone(index:number,width:number){
   const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width,height:720}});
   page.setDefaultTimeout(12000);
   const session=await page.request.post(app.origin+'/api/session',{
     headers:{Origin:app.origin},data:{...app.accounts[index],remember:true},
   });
   assert.equal(session.status(),200);
   await page.goto(app.origin);
   await page.getByRole('status').filter({hasText:/已连接|不在线|在线/}).waitFor();
   return page;
 }
 const [sender,peer]=await Promise.all([phone(0,320),phone(1,390)]);
 const field=sender.getByRole('textbox',{name:'消息',exact:true});
 await field.fill('这段文字仍是草稿');
 await button(sender,'更多功能').click();
 const choose=sender.waitForEvent('filechooser');
 await button(sender,'选择短片').click();
 await (await choose).setFiles(sample);
 await sender.waitForFunction(()=>document.querySelector<HTMLVideoElement>('.clip-draft-preview video')?.videoWidth===640);
 assert.equal((await app.store().history(null,null,'b')).messages.length,0);
 assert.equal(await sender.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await button(sender,'发送短片').click();
 const clip='#msg-1 .clip-bubble';
 await Promise.all([sender.locator(clip).waitFor(),peer.locator(clip).waitFor()]);
 assert.equal(await field.inputValue(),'这段文字仍是草稿');
 const rows=(await app.store().history(null,null,'b')).messages;
 assert.equal(rows.length,1);
 const id=rows[0].clip?.id;
 assert.ok(id);
 assert.equal(rows[0].clip?.hasAudio,true);
 await peer.locator(clip).click();
 const player=peer.locator('.clip-viewer video');
 await player.waitFor();
 await peer.waitForFunction(()=>{
   const v=document.querySelector<HTMLVideoElement>('.clip-viewer video');
   return (v?.currentTime??0)>.15||[...document.querySelectorAll('.clip-viewer button')].some(b=>b.textContent==='播放短片');
 });
 if(await button(peer,'播放短片').isVisible())await button(peer,'播放短片').click();
 await peer.waitForFunction(()=>{
   const v=document.querySelector<HTMLVideoElement>('.clip-viewer video');
   return v && v.currentTime>.2 && v.buffered.length>0 && v.videoWidth>0;
 });
 await sender.locator('#msg-1 .meta').click();
 await button(sender,'撤回').click();
 await button(sender,'确认撤回').click();
 await player.waitFor({state:'detached'});
 await sender.getByText('短片已撤回。',{exact:true}).waitFor();
 assert.equal(await button(sender,'查看短片消息').count(),0);
 for(const p of [sender,peer]){
   await p.locator(clip).waitFor({state:'detached'});
   assert.equal((await p.request.get(app.origin+'/api/room/videos/'+id)).status(),404);
 }
 assert.equal(await field.inputValue(),'这段文字仍是草稿');
 assert.deepEqual(await readdir(pending),[]);
 assert.deepEqual(await readdir(app.mediaRoot),[]);
});
