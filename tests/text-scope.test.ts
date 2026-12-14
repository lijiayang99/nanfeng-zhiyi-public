import { test } from 'node:test';
import assert from 'node:assert/strict';
import {boot} from './helpers.ts';
import type {Room} from '../packages/contracts/chat.ts';

test('只给记住的会话提供待发密钥，同账号另一次登录也不能代为重放',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const first=await app.login(app.accounts[0]);
  const other=await app.login(app.accounts[0]);
  const peer=await app.login(app.accounts[1]);
  const temporary=await app.login({...app.accounts[0],...{remember:false}});
  async function read(cookie:string) {
    return (await app.call('room',{cookie})).body as Room;
  }
  const {textScope}=await read(first);
  assert.match(textScope!,/^[A-Za-z0-9_-]{43}$/);
  assert.notEqual((await read(other)).textScope,textScope);
  assert.equal((await read(temporary)).textScope,undefined);
  const session=(cookie:string,scope?:unknown)=>app.call('session/text-outbox',{cookie,method:'POST',input:{textScope:scope}});
  const firstLoad=await session(first,textScope);
  assert.equal(firstLoad.status,200);
  assert.equal(firstLoad.headers.get('cache-control'),'no-store');
  const data=firstLoad.body as {key:string;sessionScope:string;memberId:string;expiresAt:number;remembered:boolean};
  assert.equal(Buffer.from(data.key,'base64').length,32);
  assert.ok(data.remembered && data.expiresAt>Date.now() && data.sessionScope===textScope && data.memberId==='a');
  assert.ok(!JSON.stringify(await read(first)).includes(data.key));
  const resumed=(await app.call('session/resume',{method:'POST',cookie:first})).body as Room;
  assert.ok(resumed.textScope===textScope && !JSON.stringify(resumed).includes(data.key));
  assert.ok(((await session(first,textScope)).body as typeof data).key===data.key);
  assert.equal((await session(first)).status,401);
  const input={body:'合成消息',clientMessageId:crypto.randomUUID(),textScope,replyPolicy:'human-only'};
  const send=(cookie:string)=>app.call('room/messages',{method:'POST',cookie,input});
  for(const cookie of [other,peer,temporary]){
    assert.equal((await session(cookie,textScope)).status,401);
    assert.equal((await send(cookie)).status,401);
  }
  assert.equal((await send(first)).status,201);
  assert.equal((await send(first)).status,200);
  assert.equal((await app.call('session/others',{method:'DELETE',cookie:other})).status,200);
  assert.equal((await session(first,textScope)).status,401);
  assert.equal((await send(first)).status,401);
});
