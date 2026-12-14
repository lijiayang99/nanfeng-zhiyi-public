import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import { emptyTodaySide, todayWindow, type TodayChange, type TodayView } from '../packages/contracts/today.ts';
import { boot } from './helpers.ts';

const day = '2026-08-31', midnight = Date.parse('2026-08-31T16:00:00.000Z');
const share = { action:'status', status:'hug', statusRevision:0, day } as const satisfies TodayChange;
const respond = { action:'response', statusRevision:1, responseRevision:0, responded:true, day } as const satisfies TodayChange;

test('北京时间月底换日，设备所在时区不参与当天状态计算', () => {
  assert.deepEqual(todayWindow(midnight-1), { day, expiresAt:midnight });
  assert.deepEqual(todayWindow(midnight), { day:'2026-09-01', expiresAt:midnight + 86_400_000 });
  assert.equal(todayWindow(Date.parse('2027-12-31T16:00:00Z')).day,'2028-01-01');
});

test('本人分享与清除，对方回应与撤回，重复和过时提交不改变其他版本', async t => {
  let now = midnight - 5;
  let generated = 0;
  const app = await boot({now:()=>now,generate:async()=>{generated++;return '不可进入的小灯合成回复';}});
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const get = (cookie:string) => app.call('room/today',{cookie});
  const put = (cookie:string, input:unknown) => app.call('room/today',{cookie,method:'PUT',input});
  assert.equal((await get('')).status,401);
  assert.equal((await put('',share)).status,401);
  assert.equal((await get(a)).headers.get('cache-control'),'no-store');
  assert.deepEqual((await get(a)).body,{day,serverNow:now,expiresAt:midnight,mine:emptyTodaySide(),theirs:emptyTodaySide()});
  for (const bad of [{...share,status:'合成自由文本'}, {...share,member:'b'}, {...share,target:'a'}, {...share,statusRevision:-1},
    {...share,statusRevision:2147483648}, {...share,day:'2026-02-29'}, {...respond,responded:'yes'}, {...respond,statusRevision:0}]) {
    assert.equal((await put(a,bad)).status,400);
  }
  const stale = await fetch(app.origin+'/api/room/today',{headers:{Cookie:b,'X-NF-Member':'a'}});
  assert.equal(stale.status,401);
  const socket = app.connect(b);
  await socket.open();
  assert.equal((await put(a,share)).status,200);
  assert.deepEqual(await socket.next(event=>event.type==='today'),{type:'today'});
  assert.equal((await put(a,share)).status,200);
  await assert.rejects(socket.next(event=>event.type==='today',100),/timed out/);
  assert.equal(((await get(b)).body as TodayView).theirs.status,'hug');
  assert.equal(((await get(b)).body as TodayView).mine.status,null);
  assert.equal((await put(a,respond)).status,409);
  assert.equal((await put(b,respond)).status,200);
  assert.equal((await put(b,respond)).status,200);
  assert.equal((await put(a,share)).status,200);
  assert.deepEqual(((await get(a)).body as TodayView).mine,{status:'hug',statusRevision:1,responded:true,responseRevision:1});
  const withdraw = {...respond,responded:false,responseRevision:1};
  assert.equal((await put(b,withdraw)).status,200);
  assert.equal((await put(b,respond)).status,409);
  assert.equal((await put(b,{...respond,responseRevision:2})).status,200);
  const replacements = await Promise.all([put(a,{...share,status:'talk',statusRevision:1}),put(a,{...share,status:'quiet',statusRevision:1})]);
  assert.deepEqual(replacements.map(result=>result.status).sort(),[200,409]);
  const updated = ((await get(b)).body as TodayView).theirs;
  assert.ok(updated.status === 'talk' || updated.status === 'quiet');
  assert.deepEqual({...updated,status:null},{status:null,statusRevision:2,responded:false,responseRevision:0});
  assert.equal((await put(b,respond)).status,409);
  const clear = {...share,status:null,statusRevision:2};
  assert.equal((await put(a,clear)).status,200);
  assert.equal((await put(a,clear)).status,200);
  assert.equal((await put(a,share)).status,409);
  assert.equal((await put(b,{...respond,statusRevision:3})).status,409);
  assert.equal((await put(b,{...share,status:'well'})).status,200);
  await socket.close();
  await app.restart();
  assert.equal(((await get(a)).body as TodayView).theirs.status,'well');
  now = midnight;
  assert.equal((await put(a,{...respond,statusRevision:1})).status,409);
  assert.deepEqual(((await get(a)).body as TodayView).theirs,emptyTodaySide());
  assert.equal((await put(a,{...share,day:'2026-09-01'})).status,200);
  assert.equal((await put(b,respond)).status,409);
  assert.equal((await app.store().history(null,null)).messages.length,0);
  assert.deepEqual(await app.store().moments(),[]);
  assert.equal(generated,0);
  await app.call('session',{cookie:a,method:'DELETE'});
  assert.equal((await put(a,{...share,day:'2026-09-01'})).status,401);
});

test('逻辑快照当天恢复状态与撤销版本，次日不复活并验证字段与标记', async t => {
  let now = midnight - 5;
  const app = await boot({now:()=>now});
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const put = (cookie:string,input:TodayChange) => app.call('room/today',{cookie,method:'PUT',input});
  await put(a,share);
  await put(a,{...share,status:null,statusRevision:1});
  await put(b,{...share,status:'quiet'});
  await put(a,respond);
  const stage = join(app.dir,'archive');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const path = join(stage,'room.jsonl');
  const manifest = await readFile(path,'utf8');
  assert.match(manifest,/today-card-v1/);
  const target=join(app.dir,'restored');
  await restore(stage,target,()=>now);
  const restored = await openStore(join(target,'db'),()=>now);
  try {
    const { token } = await restored.pair('a',true);
    const result = await restored.today(tokenDigest(token));
    assert.ok(typeof result==='object');
    assert.deepEqual(result.view.mine,{...emptyTodaySide(),statusRevision:2});
    assert.deepEqual(result.view.theirs,{status:'quiet',statusRevision:1,responded:true,responseRevision:1});
  } finally { await restored.close(); }
  now=midnight;
  const next=join(app.dir,'after-midnight');
  await restore(stage,next,()=>now);
  const after=await openStore(join(next,'db'),()=>now);
  try {
    const { token } = await after.pair('b',true);
    const result = await after.today(tokenDigest(token));
    assert.ok(typeof result==='object');
    assert.deepEqual(result.view.mine,emptyTodaySide());
  } finally { await after.close(); }
  const exportAfter=join(app.dir,'expired-export');
  await mkdir(exportAfter);
  await app.store().snapshot(app.mediaRoot,exportAfter);
  assert.doesNotMatch(await readFile(join(exportAfter,'room.jsonl'),'utf8'), /today-card-v1|"status":"quiet"/);

  const lines = manifest.trim().split('\n').map(line=>JSON.parse(line));
  async function useFixture(name:string, change:(entries:typeof lines)=>void) {
    const entries = structuredClone(lines);
    change(entries);
    await writeFile(path,entries.map(line=>JSON.stringify(line)).join('\n')+'\n');
    return restore(stage,join(app.dir,name),()=>midnight-1);
  }
  await assert.rejects(useFixture('missing-field',entries=>{delete entries.find(row=>row.table==='room_sequence').rows[0].today_card;}));
  await assert.rejects(useFixture('invalid-side',entries=>{entries.find(row=>row.table==='room_sequence').rows[0].today_card.b.responded=false;}));
  await useFixture('legacy-no-feature',entries=>{
    entries.splice(entries.findIndex(row=>row.requires==='today-card-v1'),1);
    delete entries.find(row=>row.table==='room_sequence').rows[0].today_card;
  });
  await useFixture('legacy-export-of-new-live-data',entries=>{
    entries.splice(entries.findIndex(row=>row.requires==='today-card-v1'),1);
  });
});
