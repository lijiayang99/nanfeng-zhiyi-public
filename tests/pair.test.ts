import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { boot } from './helpers.ts';

test('共同密码允许两种身份并保留旧登录，切换设备不互相挤下线',async t=>{
  const store = await openStore();
  t.after(()=>store.close());
  await store.seedDemo();
  const device = await store.pair('a',true);
  const digest = tokenDigest(device.token);
  const password=randomUUID();
  assert.equal(await store.sharedLogin('AA',password,true),null);
  assert.equal(await store.setLogin(digest,{...await store.loginSettings(),password,current:''}),'ok');
  const a=await store.sharedLogin('aa',password,true);
  const b=await store.sharedLogin('Bb',password,false);
  assert.ok(a && b);
  assert.equal(a.maxAge,365*86400);
  assert.equal(b.maxAge,null);
  assert.equal((await store.session(tokenDigest(a.token))).id,'a');
  assert.equal((await store.session(tokenDigest(b.token))).id,'b');
  assert.equal((await store.session(digest)).id,'a');
  await store.signOut(tokenDigest(a.token));
  assert.equal((await store.session(tokenDigest(b.token))).id,'b');
  assert.equal(await store.sharedLogin('xx',password,true),null);
  assert.equal(await store.sharedLogin('AA',randomUUID(),true),null);
});

test('仅可信会话可设置，拒绝相同缩写、短密码和过期身份',async t=>{
  const store=await openStore();
  t.after(()=>store.close());
  await store.seedDemo();
  const update={a:'AA',b:'BB',password:randomUUID(),current:'',revision:0};
  const temp=tokenDigest((await store.pair('b',false)).token);
  const a=tokenDigest((await store.pair('a',true)).token);
  assert.equal(await store.setLogin(temp,update),'forbidden');
  assert.equal(await store.setLogin(a,{...update,b:'AA'}),'invalid');
  assert.equal(await store.setLogin(a,{...update,password:'short'}),'invalid');
  await store.signOut(a);
  assert.equal(await store.setLogin(a,update),'forbidden');
});

test('双方修改需验证旧密码和修订号，重启保留设置和历史',async t=>{
  const app=await boot();
  t.after(()=>app.cleanup());
  const store=app.store();
  const a=tokenDigest((await store.pair('a',true)).token);
  const b=tokenDigest((await store.pair('b',true)).token);
  const setup={a:'AA',b:'BB',password:randomUUID(),current:'',revision:0};
  const next={...setup,b:'YY',revision:1,password:randomUUID()};
  await store.write(a,randomUUID(),{text:'本地合成留言',attachmentId:null});
  assert.equal(await store.setLogin(a,setup),'ok');
  assert.equal(await store.setLogin(b,setup),'conflict');
  assert.equal(await store.setLogin(b,next),'wrong');
  assert.equal(await store.setLogin(b,{...next,current:setup.password}),'ok');
  await app.restart();
  assert.deepEqual(await app.store().loginSettings(),{a:'AA',b:'YY',revision:2});
  assert.equal(await app.store().sharedLogin('AA',setup.password,true),null);
  const user=await app.store().sharedLogin('yy',next.password,true);
  assert.ok(user);
  assert.equal((await app.store().history(null,null,'b')).messages[0].body,'本地合成留言');
});

test('并发首次设置只接受一方，单独修改缩写保留密码',async t=>{
  const store=await openStore();
  t.after(()=>store.close());
  await store.seedDemo();
  const a=tokenDigest((await store.pair('a',true)).token);
  const password=randomUUID();
  const setup={...await store.loginSettings(),password,current:''};
  const results=await Promise.all([store.setLogin(a,setup),store.setLogin(a,setup)]);
  assert.deepEqual(results.sort(),['conflict','ok']);
  assert.equal(await store.setLogin(a,{a:'NN',b:'BB',revision:1,current:password,password:''}),'ok');
  assert.ok(await store.sharedLogin('NN',password,true));
});
