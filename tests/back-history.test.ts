import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackHistory } from '../apps/web/navigation/backHistory.ts';

function setup() {
  let depth=0, intercepts=0, closed=0;
  const states: {nf:string;depth:number}[]=[];
  const events=new EventTarget();
  let index=0;
  const pending:number[]=[];
  const history={
    get state(){return states[index];},
    replaceState(value:typeof states[number]){states[index]=value;},
    pushState(value:typeof states[number]){states.splice(++index,Infinity,value);},
    go(n:number){pending.push(n);},
    back(){pending.push(-1);},
  };
  const browser=Object.assign(events,{history}) as unknown as Window;
  const nav=createBackHistory({
    depth:()=>depth,
    intercept(){intercepts++;return false;},
    pop(to){depth=to;},
  },browser);
  const unmount=nav.mount();
  function go(n:number){
    index+=n;
    assert.ok(index>=0 && index<states.length);
    events.dispatchEvent(Object.assign(new Event('popstate'),{state:history.state}));
  }
  function settle(){
    let allowance=8;
    while(pending.length){assert.ok(--allowance>0);go(pending.shift()!);}
  }
  function layer(){
    const release=nav.registerOverlay(()=>{closed++;release()});
    return release;
  }
  return {states,history,go,settle,layer,unmount,
    holdNotification(){
      index+=pending.shift()!;
      const state=history.state;
      return ()=>events.dispatchEvent(Object.assign(new Event('popstate'),{state}));
    },
    push(){depth++;nav.push();},
    back(to:number){const from=depth;depth=to;nav.back(from,to);},
    result:()=>[depth,history.state.depth,closed,intercepts,pending.length]};
}

test('临时返回位释放期间，快速重开、来电和后续路由互不抢占',async()=>{
  const s=setup();
  const close=s.layer();
  assert.deepEqual(Object.keys(s.history.state).sort(),['depth','nf']);
  close();await Promise.resolve();
  assert.deepEqual(s.result(),[0,-1,0,0,1]);
  s.layer();s.settle();
  assert.deepEqual(s.result(),[0,-1,0,0,0]);
  s.go(-1);await Promise.resolve();
  assert.deepEqual(s.result(),[0,0,1,0,0]);
  const done=s.layer();
  done();await Promise.resolve();
  s.push();s.settle();
  assert.deepEqual(s.result(),[1,1,1,0,0]);
  s.back(0);s.layer();s.settle();
  assert.deepEqual(s.result(),[0,-1,1,0,0]);
  s.unmount();
});

test('系统前进不会重开旧页或缩小来电，跨级返回只先关覆盖层',()=>{
  const s=setup();
  s.push();s.push();s.push();s.go(-1);
  s.layer();s.go(1);s.settle();
  assert.deepEqual(s.result(),[2,2,0,1,0]);
  s.go(-2);
  assert.deepEqual(s.result(),[2,2,1,1,0]);
  assert.deepEqual(s.states.map(item=>item.depth),[0,1,2]);
  s.go(-1);
  assert.deepEqual(s.result(),[1,1,1,2,0]);
  s.unmount();
});

test('换号后的旧位置只保留本会话锚点，禁用历史写入不影响页面内返回',()=>{
  const s=setup();
  const token=s.history.state.nf;
  s.states[0]={nf:'old',depth:4};
  s.go(0);
  assert.deepEqual(s.history.state,{nf:token,depth:0});
  s.layer();s.go(-1);
  assert.deepEqual(s.result(),[0,0,1,0,0]);
  s.history.pushState=s.history.replaceState=()=>{throw new Error('blocked')};
  s.push();s.back(0);s.settle();
  assert.deepEqual(s.result(),[0,0,1,0,0]);
  s.unmount();
});

test('内置浏览器不返回 popstate 时，后续路由仍能被记录',async()=>{
  const s=setup();
  s.history.go=()=>{};
  s.push();s.back(0);
  await new Promise(resolve=>setTimeout(resolve,1800));
  assert.equal(s.history.state.depth,0);
  s.push();
  assert.deepEqual(s.states.map(item=>item.depth).slice(-2),[0,1]);
  s.unmount();
});

test('没有 Navigation API 时迟到的通知不会缩小新来电，也不会改变原返回路径',async()=>{
  const s=setup();
  s.push();s.push();s.back(1);
  const notify=s.holdNotification();
  s.layer();
  await new Promise(resolve=>setTimeout(resolve,1800));
  notify();
  assert.deepEqual(s.states.map(item=>item.depth),[0,1,2]);
  assert.deepEqual(s.result(),[1,1,0,0,0]);
  s.go(-1);
  assert.deepEqual(s.result(),[1,1,1,0,0]);
  s.go(-1);
  assert.deepEqual(s.result(),[0,0,1,1,0]);
  s.unmount();
});
