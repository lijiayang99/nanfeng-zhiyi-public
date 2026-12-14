import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp,readFile,readdir,rm,mkdir,cp,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { openStore, tokenDigest } from '../apps/server/store.ts';
import { MediaStore } from '../apps/server/media.ts';
import { restore } from '../infra/archive/restore.ts';

const run = promisify(execFile);

test('V1 与 V2 合成恢复保留序号、引用、媒体、纪念日、回忆和登录设置', async t=>{
  const root=await mkdtemp(join(tmpdir(),'nf-restore-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const db=await openStore();
  const media=new MediaStore(join(root,'media'));
  await media.init();
  const stage=join(root,'stage');
  const stageAfterDetach=join(root,'after-detach');
  await mkdir(stage);
  await mkdir(stageAfterDetach);
  const dest=join(root,'restored');
  const secret=crypto.randomUUID();
  const keys:string[]=[];
  const albumId=crypto.randomUUID();
  const creationId=crypto.randomUUID(), deletedKey=crypto.randomUUID();
  const retiredAlbumId=crypto.randomUUID();
  const anniversary={date:'2020-01-02',revision:1};
  const memory={date:'2020-01-02',title:'合成条目',body:'合成回忆',kind:'memory',shareAI:false} as const;
  let digest='';
  let peerDigest='';
  try{
    await db.seedDemo();
    digest=tokenDigest((await db.pair('a',true)).token);
    peerDigest=tokenDigest((await db.pair('b',true)).token);
    assert.equal(await db.setLogin(digest,{a:'AA',b:'BB',password:secret,current:'',revision:0}),'ok');
    await db.write(digest,crypto.randomUUID(),{text:'合成测试\n😊',attachmentId:null});
    for(const kind of ['image','audio'] as const) {
      const key=await media.save(Buffer.from('sample'),kind==='image'?'jpg':'webm');
      keys.push(key);
      const att=await db.createAttachment({uploaderId:'a',kind,mime:kind==='image'?'image/jpeg':'audio/webm',
        width:null,height:null,storageKey:key,bytes:6});
      await db.write(digest,crypto.randomUUID(),{text:null,attachmentId:att.id,replyToSeq:1});
    }
    await db.favorite(digest,1,true);
    const recalledKey=await media.save(Buffer.from('recalled'),'jpg');
    const recalled=await db.createAttachment({uploaderId:'b',kind:'image',mime:'image/jpeg',
      width:null,height:null,storageKey:recalledKey,bytes:8});
    await db.write(peerDigest,crypto.randomUUID(),{text:null,attachmentId:recalled.id});
    await db.write(digest,crypto.randomUUID(),{text:'仍引用撤回占位',attachmentId:null,replyToSeq:4});
    assert.deepEqual(await db.recall(peerDigest,4),{changed:true,key:recalledKey});
    // The file can remain after a failed unlink, but is never added to a logical snapshot.
    await media.save(Buffer.from('unattached'),'jpg');
    assert.deepEqual(await db.changeAnniversary(digest,{date:anniversary.date,revision:0}),anniversary);
    for (const id of [albumId,retiredAlbumId]) {
      const storageKey=await media.save(Buffer.from('sample'),'jpg');
      const result=await db.createAlbumPhoto(digest,{
        id,digest:'a'.repeat(64),mime:'image/jpeg',width:1,height:1,bytes:6,storageKey,
      });
      assert.equal(result.kind,'inserted');
      if(id===albumId) keys.push(storageKey);
    }
    const transient=await db.changeMoment(digest,memory,undefined,deletedKey);
    assert.ok(Array.isArray(transient));
    assert.deepEqual(await db.changeMoment(digest,{remove:true,id:transient[0].id,revision:1}),[]);
    const saved=await db.changeMoment(peerDigest,{...memory,sourceSeqs:[2,1],albumPhotoIds:[albumId]},undefined,creationId);
    assert.ok(Array.isArray(saved));
    assert.equal(await db.removeAlbumPhoto(peerDigest,albumId),'removed');
    assert.equal(await db.removeAlbumPhoto(peerDigest,retiredAlbumId),'removed');
    await db.snapshot(media.root,stage);
    const detached=await db.changeMoment(peerDigest,{...saved[0],albumPhotoIds:[]});
    assert.ok(Array.isArray(detached));
    await db.snapshot(media.root,stageAfterDetach);
    const late=await db.write(peerDigest,crypto.randomUUID(),{text:'快照之后的数据',attachmentId:null});
    assert.ok('kind' in late && late.message.seq===6);
    await media.remove(keys[0]);
    await mkdir(join(root,'missing'));
    await assert.rejects(db.snapshot(media.root,join(root,'missing')));
  } finally {await db.close();}
  await mkdir(join(root,'unpacked'));
  await run('bash',['-euo','pipefail','-c',`
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=test -keyout test.key -out cert.pem 2>/dev/null
    tar -C stage -cf - room.jsonl media | gzip -1 | openssl cms -encrypt -binary -stream -aes-256-gcm -outform DER -out archive.cms -recip cert.pem -keyopt rsa_padding_mode:oaep
    openssl cms -decrypt -binary -inform DER -in archive.cms -recip cert.pem -inkey test.key > restore.tgz
    tar -C unpacked -xzf restore.tgz
    head -c -20 archive.cms > partial.cms
    if openssl cms -decrypt -binary -inform DER -in partial.cms -recip cert.pem -inkey test.key >/dev/null 2>&1; then exit 1; fi
  `],{cwd:root});
  // v1 and the new block format must produce the same input to restore().
  const legacy=join(root,'legacy-db');
  await restore(join(root,'unpacked'),legacy);
  const script=join(process.cwd(),'infra/archive/incremental.py');
  await run('bash',['-euo','pipefail','-c',`
    mkdir receiver
    cp cert.pem receiver/recipient.pem
    cp test.key receiver/recovery.key
    python3 -I "$1" pack stage v2 receiver/recipient.pem room-20261213000001
    python3 -I "$1" pack after-detach v2 receiver/recipient.pem room-20261213000002
    python3 -I - "$1" <<'PY'
from pathlib import Path
import runpy
import sys
archive = runpy.run_path(sys.argv[1])
for name in ('room-20261213000001', 'room-20261213000002'):
    source = Path('v2', name, 'sealed')
    archive['receive'](Path('receiver'), name, archive['sha'](source/'index.cms'), str(source))
PY
    python3 -I "$1" restore receiver room-20261213000001 rebuilt
    python3 -I "$1" restore receiver room-20261213000002 rebuilt-detached
    cmp unpacked/room.jsonl rebuilt/room.jsonl
    cmp after-detach/room.jsonl rebuilt-detached/room.jsonl
  `,'restore-test',script],{cwd:root});
  await restore(join(root,'rebuilt'),dest);
  const detachedDest=join(root,'restored-detached');
  await restore(join(root,'rebuilt-detached'),detachedDest);
  const detached=await openStore(join(detachedDest,'db'));
  try {
    assert.equal((await detached.moments())[0].albumPhotoIds,undefined);
    assert.equal(await detached.albumImage(albumId),undefined);
    assert.equal((await detached.replayAlbumUpload(albumId,'a','a'.repeat(64)))?.kind,'conflict');
    assert.deepEqual((await readdir(join(detachedDest,'media'))).sort(),keys.slice(0,2).sort());
  } finally {await detached.close();}
  const priorFormat=join(root,'prior-format');
  await mkdir(priorFormat);
  await cp(join(stageAfterDetach,'media'),join(priorFormat,'media'),{recursive:true});
  const detachedJsonl=await readFile(join(stageAfterDetach,'room.jsonl'),'utf8');
  await writeFile(join(priorFormat,'room.jsonl'),detachedJsonl.split('\n').filter(line=>
    !line.startsWith('{"table":"moment_creations"')&&!line.startsWith('{"table":"album_photos"')&&!line.startsWith('{"table":"moment_album_photos"')).join('\n'));
  const priorDest=join(root,'restored-prior-format');
  await restore(priorFormat,priorDest);
  const prior=await openStore(join(priorDest,'db'));
  try {
    assert.deepEqual(await prior.albumPage(),{photos:[],more:false});
    assert.deepEqual((await prior.history(null,null)).messages.map(message=>message.seq),[1,2,3,4,5]);
  } finally {await prior.close();}
  await assert.rejects(restore(stage,dest));
  for(const directory of [legacy,dest]) {
    const recovered=await openStore(join(directory,'db'));
    try{
      const {messages}=await recovered.history(null,null,'a');
      assert.deepEqual(messages.map(m=>m.seq),[1,2,3,4,5]);
      assert.deepEqual(messages.map(m=>m.bodyType),['text','image','audio','text','text']);
      assert.equal(messages[0].favorite,true);
      assert.equal(messages[1].replyTo?.body,'合成测试\n😊');
      assert.equal(messages[2].replyTo?.seq,1);
      assert.equal(messages[3].recalled,true);
      assert.equal(messages[3].attachment,null);
      assert.equal(messages[4].replyTo?.seq,4);
      assert.equal(messages[4].replyTo?.recalled,true);
      assert.equal(await recovered.session(digest),undefined);
      assert.equal(await recovered.session(peerDigest),undefined);
      assert.deepEqual(await recovered.anniversary(),anniversary);
      const [moment]=await recovered.moments();
      assert.deepEqual(moment.sourceSeqs,[2,1]);
      assert.equal(moment.sources?.[0].photo,messages[1].attachment?.id);
      assert.equal(moment.sources?.[1].photo,null);
      assert.deepEqual(moment.albumPhotoIds,[albumId]);
      assert.deepEqual(await recovered.albumPage(),{photos:[],more:false});
      assert.equal((await recovered.albumImage(albumId))?.storageKey,keys[2]);
      assert.equal(await recovered.albumImage(retiredAlbumId),undefined);
      assert.deepEqual({date:moment.date,title:moment.title,body:moment.body,kind:moment.kind,shareAI:moment.shareAI},memory);
      const a=await recovered.sharedLogin('AA',secret,true);
      const b=await recovered.sharedLogin('BB',secret,true);
      assert.ok(a && b);
      assert.equal((await recovered.replayAlbumUpload(retiredAlbumId,'a','a'.repeat(64)))?.kind,'conflict');
      assert.equal((await recovered.session(tokenDigest(a.token)))?.id,'a');
      assert.equal((await recovered.session(tokenDigest(b.token)))?.id,'b');
      for(const key of keys) assert.equal((await readFile(join(directory,'media',key))).toString(),'sample');
      assert.deepEqual((await readdir(join(directory,'media'))).sort(),[...keys].sort());
      const renewed=tokenDigest(a.token);
      assert.equal(await recovered.changeMoment(renewed,memory,undefined,deletedKey),'conflict');
      const replay=await recovered.changeMoment(renewed,{...memory,sourceSeqs:[2,1],albumPhotoIds:[albumId]},undefined,creationId);
      assert.deepEqual(replay,[moment]);
      const deleted=await recovered.changeMoment(renewed,{remove:true,id:moment.id,revision:moment.revision});
      assert.deepEqual(deleted,[]);
      assert.equal(await recovered.changeMoment(renewed,memory,undefined,creationId),'conflict');
      const next=await recovered.write(tokenDigest(a.token),crypto.randomUUID(),{text:'恢复副本的新消息',attachmentId:null});
      assert.ok('kind' in next && next.message.seq===6);
    }finally{await recovered.close();}
    const reopened=await openStore(join(directory,'db'));
    try{
      const {messages}=await reopened.history(null,null,'a');
      assert.equal(messages.at(-1)?.body,'恢复副本的新消息');
    }finally{await reopened.close();}
  }
});

test('历史快照分页让出数据库，保留原可见性，追加交错时不发布半份快照', async t=>{
  const { PGlite }=await import('@electric-sql/pglite');
  const { schema }=await import('../apps/server/store.ts');
  const { createAccounts }=await import('../apps/server/persistence/accounts.ts');
  const { createArchive }=await import('../apps/server/persistence/archive.ts');
  const { exportRoom }=await import('../apps/server/snapshot.ts');
  const root=await mkdtemp(join(tmpdir(),'nf-history-snapshot-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const db=new PGlite();
  t.after(()=>db.close());
  await db.exec(schema);
  await createAccounts(db).seedDemo();
  const archive=createArchive(db);
  const hex=(i:number)=>i.toString(16).padStart(64,'0');
  const row=(i:number)=>({id:hex(i),speakerId:'a' as const,text:'测试 "换行"\n😺 '+i,
    at:Date.UTC(2025,1,1,1,i),ordinal:i,image:null,showTime:true});
  const original=Array.from({length:19},(_,i)=>row(i+1));
  await archive.importArchive(hex(99),original);
  // Run a real write after the first history query. Calling this inside a
  // transaction owning the whole export would block the writer.
  let pages=0;
  let change=async()=>{await archive.hideArchiveBatch(hex(99))};
  const query=db.query.bind(db);
  t.mock.method(db,'query',async(...args:Parameters<typeof query>)=>{
    const result=await query(...args);
    if(args[0].includes('FROM archive_entries') && args[0].includes('LIMIT 8') && ++pages===1)await change();
    return result;
  });
  const stage=join(root,'first');
  await mkdir(stage);
  await exportRoom(db,root,stage);
  assert.equal(pages,3);
  assert.equal((await archive.archiveBatchStatus(hex(99))).visible,0);
  const recovered=join(root,'copy');
  await restore(stage,recovered);
  const copy=await openStore(join(recovered,'db'));
  try {
    assert.deepEqual((await copy.archivePage()).entries.reverse(),original);
  } finally {await copy.close()}
  const next=join(root,'next');
  await mkdir(next);
  pages=0;
  change=async()=>{await archive.importArchive(hex(100),[row(50)])};
  await assert.rejects(exportRoom(db,root,next),{message:'archive changed'});
  assert.ok(!(await readFile(join(next,'room.jsonl'),'utf8')).includes('{"end":1}'));
  const retry=join(root,'retry');
  await mkdir(retry);
  await exportRoom(db,root,retry);
  const destination=join(root,'latest');
  await restore(retry,destination);
  const latest=await openStore(destination+'/db');
  try {
    assert.deepEqual((await latest.archivePage()).entries,[row(50)]);
    assert.deepEqual(await latest.archiveBatchStatus(hex(99)),{total:19,visible:0});
  } finally {await latest.close()}
});
