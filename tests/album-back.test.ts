import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import type { LampInput } from '../apps/server/lamp.ts';
import { ALBUM_NOTE_LIMIT, type AlbumBack, type AlbumRemovalConfirmation } from '../packages/contracts/album.ts';
import type { Moment } from '../packages/contracts/moments.ts';
import { restore } from '../infra/archive/restore.ts';
import { boot } from './helpers.ts';

test('照片背面只改本人，双方同步，冲突保留原值，清空及迟到重试不恢复旧文', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const a2 = await app.login(app.accounts[0]);
  const id = crypto.randomUUID(), photo = 'room/album/' + id, path = photo + '/back';
  const get = (cookie:string) => app.call(path,{cookie});
  const put = (cookie:string, input:unknown) => app.call(path,{cookie,method:'PUT',input});
  const first = {text:'合成甲',revision:0}, second = {text:'合成乙',revision:0};
  assert.equal((await get('')).status,401);
  assert.equal((await put('',first)).status,401);
  assert.equal((await get(a)).status,404);
  assert.equal((await put(a,first)).status,404);
  const upload = await app.call(photo,{cookie:a,method:'PUT',contentType:'image/png',
    raw:await readFile('apps/web/public/favicon.png')});
  assert.equal(upload.status,201);
  const empty = {text:'',revision:0};
  const initial = await get(b);
  assert.equal(initial.headers.get('cache-control'),'no-store');
  assert.deepEqual(initial.body,{...upload.body as object,notes:{a:empty,b:empty},stories:[]});
  for (const value of [{...first,owner:'b'}, {text:3,revision:0}, {text:'遗漏版本'}, {...first,revision:-1},
    {...first,revision:0.5},{...first,revision:2147483648}, {...first,text:'\0'}, {...first,text:'\ud800'},
    {...first,text:'长'.repeat(ALBUM_NOTE_LIMIT+1)}]) assert.equal((await put(a,value)).status,400);
  const stale = await fetch(app.origin+'/api/'+path,{method:'PUT',headers:{
    Cookie:b,Origin:app.origin,'X-NF-Member':'a','Content-Type':'application/json'},body:JSON.stringify(first)});
  assert.equal(stale.status,401);
  const sockets = [a,b,a2].map(app.connect);
  await Promise.all(sockets.map(s=>s.open()));
  const pair = await Promise.all([put(a,first),put(a2,first)]);
  assert.deepEqual(pair.map(r=>r.status),[200,200]);
  assert.deepEqual(pair[0].body,pair[1].body);
  for (const socket of sockets) {
    assert.deepEqual(await socket.next(e=>e.type==='album'),{type:'album',notes:true});
    await assert.rejects(socket.next(e=>e.type==='album',80),/timed out/);
  }
  await Promise.all(sockets.map(s=>s.close()));
  const writes = await Promise.all([put(a,{text:'甲二',revision:1}),put(a2,{text:'甲三',revision:1}),put(b,second)]);
  assert.deepEqual(writes.slice(0,2).map(r=>r.status).sort(),[200,409]);
  assert.equal(writes[2].status,200);
  const back = (await get(b)).body as AlbumBack;
  assert.deepEqual((await get(a)).body,back);
  assert.equal(back.notes.a.revision,2);
  assert.match(back.notes.a.text,/^甲[二三]$/);
  assert.deepEqual(back.notes.b,{text:second.text,revision:1});
  const clear = {text:'',revision:2};
  const cleared = await put(a,clear);
  assert.deepEqual((cleared.body as AlbumBack).notes,{a:{text:'',revision:3},b:back.notes.b});
  await app.restart();
  assert.deepEqual((await put(a2,clear)).body,cleared.body);
  assert.equal((await put(a,first)).status,409);
  assert.deepEqual((await get(b)).body,cleared.body);
  assert.deepEqual((await app.call('room/album',{cookie:a})).body,{photos:[back.photo],more:false});
  assert.equal((await app.store().history(null,null)).messages.length,0);
  assert.equal((await app.call('session',{cookie:a,method:'DELETE'})).status,200);
  assert.equal((await put(a,{text:'撤销会话',revision:3})).status,401);
});

test('照片来源与关联故事只给摘要，注记不进小灯，移除后旧故事仍可读图，快照不留注记', async t => {
  const inputs:LampInput[] = [];
  const app = await boot({generate:async input=>{inputs.push(input);return '合成回答';}});
  t.after(app.cleanup);
  const [a,b] = await Promise.all(app.accounts.map(app.login));
  const id = crypto.randomUUID(), photo = 'room/album/' + id, path = photo + '/back';
  const raw = await readFile('apps/web/public/favicon.png');
  const saved = await app.call(photo,{cookie:b,method:'PUT',raw,contentType:'image/png'});
  assert.equal(saved.status,201);
  const note = {text:'海边合成私注',revision:0};
  const put = (cookie:string,input:unknown) => app.call(path,{cookie,method:'PUT',input});
  const [s1,s2] = await Promise.all((['a','b'] as const).map(async id=>tokenDigest((await app.store().pair(id,true)).token)));
  await app.store().profile(s2,{revision:(await app.store().duty('b')).profile.revision,nickname:'',learning:true});
  assert.equal((await put(a,note)).status,200);
  const other = '乙'.repeat(ALBUM_NOTE_LIMIT);
  assert.equal((await put(b,{revision:0,text:' '+other+' '})).status,200);
  assert.equal((await app.store().duty('b')).count,0);
  const memory = {date:'2026-01-01',kind:'memory',title:'海边合成回忆',body:'合成正文',shareAI:true,albumPhotoIds:[id]};
  const save = (date:string)=>app.call('room/moments/with-album',{cookie:a,method:'PUT',input:{...memory,date}});
  await save('2026-01-01');
  const items = (await save('2026-02-01')).body as Moment[];
  assert.equal(items.length,2);
  const back = (await app.call(path,{cookie:a})).body as AlbumBack;
  assert.equal(back.photo.uploaderId,'b');
  assert.deepEqual(back.notes,{a:{text:note.text,revision:1},b:{text:other,revision:1}});
  assert.deepEqual(back.stories,items.map(({id,title,date,revision})=>({id,title,date,revision})));
  assert.ok(!JSON.stringify(items).includes(note.text));
  await app.store().changeDuty(s2,{mode:'always'});
  const send = await app.store().write(s1,crypto.randomUUID(),{text:'海边散步',attachmentId:null});
  assert.ok('job' in send && send.job);
  await app.store().publishReply(send.job);
  assert.equal(inputs.length,1);
  assert.ok(inputs[0].memories.length);
  assert.ok(!JSON.stringify(inputs).includes(note.text) && !JSON.stringify(inputs).includes(other));
  const snapshot = async (name:string)=>{
    const root = join(app.dir,name);
    await mkdir(root);
    await app.store().snapshot(app.mediaRoot,root);
    return root;
  };
  const active = await snapshot('active');
  const exported=await readFile(join(active,'room.jsonl'),'utf8');
  assert.equal(exported.split('{"requires":"album-notes-v1"}').length,2);
  const incompatible=join(app.dir,'future');
  await mkdir(incompatible);
  await writeFile(join(incompatible,'room.jsonl'),'{"requires":"future-version"}\n'+exported);
  await assert.rejects(restore(incompatible,join(app.dir,'unsupported')));
  const rejected=await app.call(photo,{cookie:a,method:'DELETE'});
  assert.equal(rejected.status,409);
  const {confirmation} = rejected.body as {confirmation:AlbumRemovalConfirmation};
  assert.deepEqual(rejected.body,{error:'notes_confirmation_required',id,confirmation});
  assert.equal(confirmation.revisionA,1);
  assert.equal(confirmation.revisionB,1);
  assert.match(confirmation.proof,/^[0-9a-f]{64}$/);
  assert.equal((await app.call(photo+'/with-notes',{method:'DELETE'})).status,401);
  assert.equal((await app.call(photo+'/with-notes',{cookie:a})).status,404);
  assert.deepEqual(await app.store().albumBack(id),back);
  assert.equal((await app.call(photo+'/with-notes',{cookie:a,method:'DELETE',input:confirmation})).status,200);
  assert.equal((await app.call(photo+'/with-notes',{cookie:a,method:'DELETE',input:confirmation})).status,200);
  assert.equal((await app.call(photo,{cookie:b})).status,200);
  for (const cookie of [a,b]) {
    assert.equal((await app.call(path,{cookie})).status,404);
    assert.equal((await put(cookie,note)).status,404);
  }
  const removed = await snapshot('removed');
  const jsonl = await readFile(join(removed,'room.jsonl'),'utf8');
  assert.ok(!jsonl.includes(note.text) && !jsonl.includes(other));
  for (const source of [active,removed]) {
    const dest = source+'-restored';
    await restore(source,dest);
    const db = await openStore(join(dest,'db'));
    try {
      assert.equal(await db.session(s1),undefined);
      assert.ok(await db.albumImage(id));
      assert.deepEqual(await db.albumBack(id), source===active ? back : undefined);
    } finally { await db.close(); }
  }
});

test('三种快照标记共存，清空文字仍保留版本，恢复后拒绝旧写入和缺列快照',async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const raw=await readFile('apps/web/public/favicon.png');
  const [one,two]=[crypto.randomUUID(),crypto.randomUUID()];
  for(const id of [one,two])assert.equal((await app.call('room/album/'+id,{
    cookie:a,method:'PUT',contentType:'image/png',raw,
  })).status,201);
  const before=await app.store().sharedAlbumPage();
  if(before==='conflict')assert.fail();
  assert.equal((await app.call('room/album/order',{cookie:b,method:'PUT',
    input:{orderVersion:before.orderVersion,id:one,targetId:two}})).status,200);
  const order=await app.store().sharedAlbumPage();
  assert.equal((await app.call('room/duty/pause',{cookie:a,method:'PUT',input:{paused:true,pauseRevision:0}})).status,200);
  const first={text:'合成已清除注记',revision:0};
  const put=(input:unknown)=>app.call('room/album/'+one+'/back',{cookie:b,method:'PUT',input});
  assert.equal((await put(first)).status,200);
  assert.equal((await put({text:'',revision:1})).status,200);
  assert.deepEqual(await app.store().sharedAlbumPage(),order);
  const stage=join(app.dir,'stage'),jsonl=join(stage,'room.jsonl'),dest=join(app.dir,'restored');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const data=await readFile(jsonl,'utf8');
  for(const name of ['album-notes-v1','album-order-v1','lamp-pause-v1']){
    assert.equal(data.split(JSON.stringify({requires:name})).length,2);
  }
  assert.ok(!data.includes(first.text));
  await restore(stage,dest);
  const db=await openStore(join(dest,'db'));
  try {
    assert.equal((await db.duty('a')).paused,true);
    assert.deepEqual(await db.sharedAlbumPage(),order);
    const session=tokenDigest((await db.pair('b',true)).token);
    assert.equal(await db.changeAlbumNote(session,one,first),'conflict');
    assert.deepEqual((await db.albumBack(one))?.notes.b,{text:'',revision:2});
  } finally { await db.close(); }
  await writeFile(jsonl,'{"requires":"album-notes-v1"}\n'+data);
  await assert.rejects(restore(stage,join(app.dir,'duplicate-notes')));
  await writeFile(jsonl,data.replace('"note_revision_b":2','"unavailable":2'));
  await assert.rejects(restore(stage,join(app.dir,'missing-notes')));
});

test('带注记移除绑定会话、照片与双方版本，旧确认不能清掉后来写入或已清空的文字', async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const a2=await app.login(app.accounts[0]);
  const raw=await readFile('apps/web/public/favicon.png');
  const one=crypto.randomUUID(),two=crypto.randomUUID(),photo='room/album/'+one;
  const write=async(cookie:string,revision:number,text:string,id:string=one)=>{
    const result=await app.call('room/album/'+id+'/back',{cookie,method:'PUT',input:{revision,text}});
    assert.equal(result.status,200);
    return result.body;
  };
  for(const id of [one,two]){
    assert.equal((await app.call('room/album/'+id,{cookie:a,method:'PUT',contentType:'image/png',raw})).status,201);
    await write(b,0,'第一份合成注记',id);
  }
  const getConfirmation=async(cookie:string=a)=>{
    const result=await app.call(photo,{cookie,method:'DELETE'});
    assert.equal(result.status,409);
    assert.equal(result.headers.get('cache-control'),'no-store');
    const {confirmation}=result.body as {confirmation:AlbumRemovalConfirmation};
    assert.deepEqual(result.body,{id:one,error:'notes_confirmation_required',confirmation});
    assert.deepEqual(Object.keys(confirmation).sort(),['proof','revisionA','revisionB']);
    return confirmation;
  };
  const remove=(cookie:string,input:unknown,id:string=one)=>app.call('room/album/'+id+'/with-notes',{
    method:'DELETE',cookie,input,
  });
  const before=await app.store().sharedAlbumPage();
  const start=await getConfirmation();
  assert.deepEqual([start.revisionA,start.revisionB],[0,1]);
  for(const invalid of [undefined,true,{}, {revisionA:0,revisionB:1}, {...start,revisionA:-1},
    {...start,revisionB:'1'},{...start,revisionB:1.2},{...start,proof:'bad'},{...start,force:true}])
    assert.equal((await remove(a,invalid)).status,400);
  for(const cookie of [b,a2])assert.equal((await remove(cookie,start)).status,409);
  assert.equal((await remove(a,start,two)).status,409);
  assert.equal((await remove(a,{...start,proof:'0'.repeat(64)})).status,409);
  const current=await write(b,1,'刚写下的文字');
  const stale=await remove(a,start);
  assert.equal(stale.status,409);
  assert.deepEqual(stale.body,{error:'notes_changed'});
  assert.deepEqual(await app.store().albumBack(one),current);
  assert.equal((await remove(a,{...start,revisionB:2})).status,409);
  await write(b,2,'第一份合成注记');
  assert.equal((await remove(a,start)).status,409);
  const sameOwner=await getConfirmation();
  const withBoth=await write(a2,0,'同一身份刚写的');
  assert.equal((await remove(a,sameOwner)).status,409);
  assert.deepEqual(await app.store().albumBack(one),withBoth);
  await write(b,3,'');
  const last=await getConfirmation();
  await write(a2,1,'');
  assert.equal((await remove(a,last)).status,409);
  assert.deepEqual(await app.store().sharedAlbumPage(),before);
  await write(b,4,'新确认前');
  const expired=await getConfirmation();
  assert.equal((await app.call('session',{cookie:a,method:'DELETE'})).status,200);
  assert.equal((await remove(a,expired)).status,401);
  const again=await app.login(app.accounts[0]);
  assert.equal((await remove(again,expired)).status,409);
  const fresh=await getConfirmation(again);
  assert.equal((await remove(again,fresh)).status,200);
  assert.equal(await app.store().albumBack(one),undefined);
  assert.equal((await app.store().albumBack(two))?.notes.b.revision,1);
});
