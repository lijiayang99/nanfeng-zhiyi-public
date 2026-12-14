import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { memoryDay } from '../apps/server/persistence/memory-day.ts';
import { boot } from './helpers.ts';
import type { Moment } from '../packages/contracts/moments.ts';

test('同日按北京时间左闭右开，排除撤回、通话、错绑照片、其他日期与失效版本', async t => {
  const db = new PGlite();
  t.after(()=>db.close());
  await db.exec(`
    CREATE TABLE moments (id text PRIMARY KEY, revision int, kind text, date date);
    CREATE TABLE messages (seq int, recalled boolean, body_type text, attachment_id int, created_at timestamptz);
    CREATE TABLE attachments (id int, message_seq int, kind text);
    INSERT INTO moments VALUES ('a',1,'memory','2026-12-13'), ('b',1,'day','2026-12-13'), ('c',1,'memory','2026-12-17');
    INSERT INTO attachments VALUES (10,9,'image'),(11,6,'image');
    INSERT INTO messages VALUES
      (1,false,'text',null,'2026-12-12 15:59:59Z'),
      (2,true,'text',null,'2026-12-12 16:00:00Z'),
      (3,false,'call',null,'2026-12-12 16:00:00Z'),
      (4,false,'text',null,'2026-12-12 16:00:00Z'),
      (5,false,'image',10,'2026-12-13 11:00:00Z'),
      (6,false,'image',11,'2026-12-13 15:59:59Z'),
      (7,false,'text',null,'2026-12-13 16:00:00Z');`);
  assert.deepEqual(await memoryDay(db,'a',1),{firstMessage:4,firstPhoto:6});
  assert.equal(await memoryDay(db,'a',2),null);
  assert.equal(await memoryDay(db,'b',1),null);
  assert.deepEqual(await memoryDay(db,'c',1),{firstMessage:null,firstPhoto:null});
  await db.exec('UPDATE messages SET recalled=true WHERE seq BETWEEN 4 AND 6');
  assert.deepEqual(await memoryDay(db,'a',1),{firstMessage:null,firstPhoto:null});
});

test('回忆当天定位需登录，双方共用，撤回与删除立即生效，只返回序号', async t => {
  const server=await boot();
  t.after(()=>server.cleanup());
  const {call, accounts, login}=server;
  const [a,b]=await Promise.all(accounts.map(login));
  const date=new Date(Date.now()+8*3600000).toISOString().slice(0,10);
  const result=await call('room/moments',{method:'PUT',cookie:a,input:{kind:'memory',title:'合成记录',body:'',date,shareAI:false}});
  assert.equal(result.status,200);
  const [{id,revision}]=result.body as Moment[];
  const path='room/moments/'+id+'/day?revision='+revision;
  assert.equal((await call(path)).status,401);
  assert.equal((await call(path+'&revision=1',{cookie:a})).status,400);
  const sent=await call('room/messages',{method:'POST',cookie:a,input:{body:'合成消息',clientMessageId:crypto.randomUUID()}});
  assert.equal(sent.status,201);
  assert.deepEqual((await call(path,{cookie:b})).body,{firstMessage:1,firstPhoto:null});
  assert.equal((await call('room/messages/1',{method:'DELETE',cookie:a})).status,200);
  assert.deepEqual((await call(path,{cookie:b})).body,{firstMessage:null,firstPhoto:null});
  assert.equal((await call('room/moments',{method:'DELETE',cookie:b,input:{id,revision}})).status,200);
  assert.equal((await call(path,{cookie:a})).status,404);
});
