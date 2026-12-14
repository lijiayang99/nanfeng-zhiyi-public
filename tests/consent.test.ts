import test from 'node:test';
import assert from 'node:assert/strict';
import type { DutyState } from '../packages/contracts/duty.ts';
import { boot } from './helpers.ts';

test('另一台设备关闭语气学习后，迟到的改称呼请求不能重新开启语气学习', async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const a=await app.login(app.accounts[0]), b=await app.login(app.accounts[0]);
  const state=async (cookie:string)=>(await app.call('room/duty',{cookie})).body as DutyState;
  const put=(cookie:string,input:object)=>app.call('me/lamp',{cookie,method:'PUT',input});
  const say=(replyPolicy:string)=>app.call('room/messages',{cookie:b,method:'POST',input:{
    clientMessageId:crypto.randomUUID(),body:'合成短句呀',replyPolicy,
  }});
  const original=await state(a);
  assert.equal((await put(a,{...original.profile,nickname:'测试',learning:true})).status,200);
  const earlier=await state(b);
  assert.equal((await say('allow-ai')).status,201);
  assert.equal((await say('human-only')).status,201);
  const enabled=await state(a);
  assert.equal(enabled.count,1);
  assert.equal((await put(a,{...enabled.profile,learning:false})).status,200);
  assert.equal((await state(a)).count,0);
  const late=await put(b,{...earlier.profile,nickname:'旧页面'});
  assert.equal((await say('allow-ai')).status,201);
  const after=await state(a);
  assert.deepEqual([late.status,after.profile.learning,after.count,after.profile.nickname],[409,false,0,'测试']);
});

test('同一份小灯设置只能提交一次，旧窗口、断线重放和非法版本不改动同意状态', async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const a=await app.login(app.accounts[0]), b=await app.login(app.accounts[0]);
  const get=async ()=>(await app.call('room/duty',{cookie:a})).body as DutyState;
  const save=(cookie:string,input:object)=>app.call('me/lamp',{cookie,method:'PUT',input});
  const initial=(await get()).profile;
  const change={nickname:'合成称呼',learning:true};
  assert.equal((await save('',{...initial,...change})).status,401);
  assert.equal((await save(b,change)).status,409);
  for(const revision of [-1,1.5,'0',null,2147483648]){
    assert.equal((await save(b,{...change,revision})).status,400);
  }
  assert.deepEqual((await get()).profile,initial);
  const [first,second]=await Promise.all([
    save(a,{...initial,...change}),save(b,{...initial,...change,nickname:'另外一个称呼'}),
  ]);
  assert.deepEqual([first.status,second.status].sort(),[200,409]);
  const winner=(first.status===200?first:second).body as DutyState;
  assert.deepEqual((await get()).profile,winner.profile);
  assert.equal(winner.profile.revision,initial.revision+1);
  assert.equal((await save(a,{...winner.profile,learning:false})).status,200);
  const disabled=(await get()).profile;
  await app.restart();
  assert.equal((await save(b,{...winner.profile,nickname:'掉线的改名'})).status,409);
  assert.deepEqual((await get()).profile,disabled);
  const newChoice=await save(b,{...disabled,learning:true});
  assert.equal(newChoice.status,200);
  assert.equal((await get()).count,0);
  assert.equal((await app.store().duty('b')).profile.learning,false);
});
