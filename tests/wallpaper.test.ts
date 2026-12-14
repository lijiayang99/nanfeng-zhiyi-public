import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import sharp from 'sharp';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import type { WallpaperChange, WallpaperView } from '../packages/contracts/wallpaper.ts';
import { boot } from './helpers.ts';

const room = 'room/wallpaper';
const empty={version:null,value:null};
const next=(scope:WallpaperChange['scope'],value:WallpaperChange['value'],version:string|null=null):WallpaperChange=>({scope,value,version,changeId:crypto.randomUUID()});
const preset={kind:'preset',preset:'mist'} as const;

test('个人选择和事件仅本人可见，共享修订去重，移除配图后同步清除两类引用', async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const [a,b]=await Promise.all(app.accounts.map(app.login));
  const id=crypto.randomUUID(), photo={kind:'photo',id} as const;
  const get=(cookie:string)=>app.call(room,{cookie});
  const put=(cookie:string,input:unknown)=>app.call(room,{cookie,method:'PUT',input});
  assert.equal((await get('')).status,401);
  assert.equal((await put('',next('shared',preset))).status,401);
  assert.deepEqual((await get(a)).body,{memberId:'a',personal:empty,shared:empty});
  assert.equal((await get(a)).headers.get('cache-control'),'no-store');
  const mismatched=await fetch(app.origin+'/api/'+room,{headers:{Cookie:a,'X-NF-Member':'b'}});
  assert.equal(mismatched.status,401);
  for (const input of [next('shared',{kind:'preset',preset:'theme'}),next('personal',photo)]) {
    assert.equal((await put(a,{...input,memberId:'b'})).status,400);
    assert.equal((await put(a,{...input,value:{kind:'photo',id:'https://example.com/asset'}})).status,400);
  }
  assert.equal((await put(a,next('personal',photo))).status,409);
  const raw=await sharp({create:{width:8,height:8,channels:3,background:'#b47f68'}}).png().toBuffer();
  assert.equal((await app.call(`room/album/${id}`,{cookie:a,method:'PUT',contentType:'image/png',raw})).status,201);
  assert.equal((await app.call(room+'/photo/'+id,{cookie:b})).status,200);
  assert.equal((await app.call(room+'/photo/'+id)).status,401);
  const sockets=[a,b].map(app.connect);
  await Promise.all(sockets.map(socket=>socket.open()));
  const personal=next('personal',photo);
  const personalSaved=await put(a,personal);
  assert.equal(personalSaved.status,200);
  assert.deepEqual(await sockets[0].next(event=>event.type==='wallpaper'),{type:'wallpaper'});
  await assert.rejects(sockets[1].next(event=>event.type==='wallpaper',90),/timed out/);
  assert.deepEqual((await get(b)).body,{memberId:'b',personal:empty,shared:empty});
  assert.deepEqual((await put(a,personal)).body,personalSaved.body);
  await assert.rejects(sockets[0].next(event=>event.type==='wallpaper',90),/timed out/);
  const shared=next('shared',photo);
  assert.equal((await put(b,shared)).status,200);
  for(const socket of sockets)assert.deepEqual(await socket.next(event=>event.type==='wallpaper'),{type:'wallpaper'});
  const writes=await Promise.all([put(a,next('shared',preset,shared.changeId)),put(b,next('shared',null,shared.changeId))]);
  assert.deepEqual(writes.map(result=>result.status).sort(),[200,409]);
  const current=((await get(a)).body as WallpaperView).shared;
  const photoAgain=next('shared',photo,current.version);
  assert.equal((await put(a,photoAgain)).status,200);
  const attached=await app.call('room/moments/with-album',{cookie:b,method:'PUT',input:{kind:'memory',date:'2026-08-02',title:'合成相册照片',body:'',albumPhotoIds:[id]}});
  assert.equal(attached.status,200);
  assert.equal((await app.call(`room/album/${id}`,{cookie:b,method:'DELETE'})).status,200);
  for(const socket of sockets)assert.deepEqual(await socket.next(event=>event.type==='album'),{type:'album'});
  const result=(await get(a)).body as WallpaperView;
  assert.equal(result.personal.value,null);
  assert.equal(result.shared.value,null);
  assert.notEqual(result.personal.version,personal.changeId);
  assert.notEqual(result.shared.version,photoAgain.changeId);
  assert.equal((await app.call(room+'/photo/'+id,{cookie:a})).status,404);
  assert.equal((await app.call(`room/album/${id}`,{cookie:b})).status,200);
  assert.equal((await put(a,personal)).status,409);
  assert.equal((await put(b,next('shared',photo,result.shared.version))).status,409);
  const useTheme=next('personal',{kind:'preset',preset:'theme'},result.personal.version);
  assert.equal((await put(a,useTheme)).status,200);
  await Promise.all(sockets.map(socket=>socket.close()));
  await app.restart();
  assert.equal(((await get(a)).body as WallpaperView).personal.version,useTheme.changeId);
  assert.equal((await app.store().history(null,null)).messages.length,0);
});

test('壁纸快照只保存已存在的照片引用，兼容旧档案并拒绝缺字段或相册引用', async t=>{
  const app=await boot();
  t.after(app.cleanup);
  const a=await app.login(app.accounts[0]);
  const id=crypto.randomUUID();
  const raw=await sharp({create:{width:8,height:8,channels:3,background:'#758470'}}).png().toBuffer();
  const put=(input:WallpaperChange)=>app.call(room,{cookie:a,method:'PUT',input});
  assert.equal((await app.call(`room/album/${id}`,{cookie:a,method:'PUT',contentType:'image/png',raw})).status,201);
  const shared=next('shared',{kind:'photo',id});
  await put(shared);
  await put(next('personal',preset));
  const stage=join(app.dir,'snap');
  await mkdir(stage);
  await app.store().snapshot(app.mediaRoot,stage);
  const file=join(stage,'room.jsonl'), manifest=await readFile(file,'utf8');
  assert.match(manifest,/wallpaper-v1/);
  const restoredPath=join(app.dir,'restore');
  await restore(stage,restoredPath);
  const restored=await openStore(join(restoredPath,'db'));
  try{
    const digest=tokenDigest((await restored.pair('a',true)).token);
    const result=await restored.wallpapers(digest);
    assert.ok(typeof result==='object');
    assert.equal(result.view.shared.version,shared.changeId);
    assert.deepEqual(result.view.shared.value,shared.value);
    assert.deepEqual(await restored.activeWallpaperPhoto(id),await app.store().activeWallpaperPhoto(id));
  }finally{await restored.close();}
  type Line={table?:string;requires?:string;rows?:{wallpapers?:{shared:{value:{id:string}}}}[]};
  const lines:Line[]=manifest.trim().split('\n').map(line=>JSON.parse(line));
  async function rewrite(name:string,change:(entries:Line[])=>void){
    const entries=structuredClone(lines);
    change(entries);
    await writeFile(file,entries.map(entry=>JSON.stringify(entry)).join('\n')+'\n');
    return restore(stage,join(app.dir,name));
  }
  await assert.rejects(rewrite('missing-column',entries=>{delete entries.find(row=>row.table==='room_sequence')!.rows![0].wallpapers;}));
  await assert.rejects(rewrite('missing-reference',entries=>{entries.find(row=>row.table==='room_sequence')!.rows![0].wallpapers!.shared.value.id=crypto.randomUUID();}));
  await rewrite('old-no-wallpaper',entries=>{
    entries.splice(entries.findIndex(row=>row.requires==='wallpaper-v1'),1);
    delete entries.find(row=>row.table==='room_sequence')!.rows![0].wallpapers;
  });
});
