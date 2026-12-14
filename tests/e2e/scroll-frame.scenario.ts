import assert from 'node:assert/strict';
import { test } from 'node:test';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';
import { loadAssets } from '../../apps/server/main.ts';

test('手机快速滑动首尾，聊天、我们、更多与设置只滚动正文，键盘偏移和缩放独立', {timeout:30000}, async t=>{
  const app=await boot({assets:await loadAssets()});
  const browser=await launch();
  t.after(async()=>{await browser.close();await app.cleanup()});
  const cookie=await app.login(app.accounts[1]);
  for(let i=0;i<14;i++){
    assert.equal((await app.call('room/messages',{method:'POST',cookie,
      input:{body:'合成滑动 '+i,clientMessageId:crypto.randomUUID(),replyPolicy:'human-only'}})).status,201);
  }
  const p=await browser.newPage({viewport:{width:360,height:410},isMobile:true,hasTouch:true});
  p.setDefaultTimeout(4500);
  await p.goto(app.origin);
  const click=(name:string)=>p.getByRole('button',{name,exact:true}).click();
  await p.locator('input[name=login]').fill(app.accounts[0].login);
  await p.locator('input[name=password]').fill(app.accounts[0].password);
  await click('登录');
  await p.locator('#msg-14').waitFor();
  const cdp=await p.context().newCDPSession(p);
  async function swipe(selector:string,down:boolean){
    const box=(await p.locator(selector).boundingBox())!;
    const start=box.y+box.height*(down ? .25 : .75);
    const x=box.x+box.width*.54;
    for(let n=0;n<=6;n++){
      const y=start+(down?1:-1)*box.height*.5*n/6;
      await cdp.send('Input.dispatchTouchEvent',{type:n?'touchMove':'touchStart',touchPoints:[{x,y}]});
    }
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  }
  const failures:string[]=[];
  async function check(selector:string,fixed:string[]){
    const scroller=p.locator(selector);
    await scroller.waitFor();
    const sample=()=>p.evaluate(list=>list.map(s=>Math.round(document.querySelector(s)!.getBoundingClientRect().top))
      .concat(scrollY,document.scrollingElement!.scrollTop),fixed);
    const initial=await sample();
    if(!await scroller.evaluate(el=>el.scrollHeight>el.clientHeight+8&&getComputedStyle(el).overscrollBehaviorY==='none'))
      failures.push(selector+' scroll boundary');
    for(const top of [true,false]){
      await scroller.evaluate((el,t)=>{el.scrollTop=t?0:el.scrollHeight},top);
      await swipe(selector,top);
      await p.waitForTimeout(100);
      if((await sample()).join()!==initial.join()) failures.push(selector+' moved');
    }
    await scroller.evaluate(el=>{el.scrollTop=0});
    await swipe(selector,false);
    await p.waitForTimeout(150);
    if(!await scroller.evaluate(el=>el.scrollTop>10)) failures.push(selector+' locked');
    if((await sample()).join()!==initial.join()) failures.push(selector+' moved on scroll');
  }
  await check('.timeline',['.topbar','.composer']);
  await click('打开我们');
  await check('.page-scroll',['.business-page>header']);
  await click('关闭');
  await click('更多');
  await check('.sheet.menu .sheet-inner>section',['.sheet.menu header','.sheet.menu header .round']);
  await click('关闭');
  if(!await p.evaluate(()=>[document.documentElement,document.body].every(el=>
    getComputedStyle(el).overscrollBehaviorY==='none' && getComputedStyle(el).overflowY==='hidden'))) failures.push('document');
  for(const [height,offsetTop,scale,top,expected] of [[410,-30,1,0,410],[410,36,1,0,410],
    [260,100,1,100,260],[260,190,1,150,260],[150,20,2,150,260],[410,0,1,0,410]]){
    const frame=await p.evaluate(async({height,offsetTop,scale})=>{
      const vv=visualViewport!;
      for(const [key,value] of Object.entries({height,offsetTop,scale})) Object.defineProperty(vv,key,{configurable:true,value});
      vv.dispatchEvent(new Event('scroll'));
      await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
      const rect=document.querySelector('.room')!.getBoundingClientRect();
      return [Math.round(rect.top),Math.round(rect.height)];
    },{height,offsetTop,scale});
    if(frame[0]!==top||frame[1]!==expected)failures.push('viewport '+frame.join());
  }
  assert.deepEqual(failures,[]);
});
