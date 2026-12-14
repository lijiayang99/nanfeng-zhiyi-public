import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { archivedClip, ClipInventory, clipFeature } from '../apps/server/clipArchive.ts';
import { createAccounts } from '../apps/server/persistence/accounts.ts';
import { exportRoom } from '../apps/server/snapshot.ts';
import { schema } from '../apps/server/store.ts';
import { restore } from '../infra/archive/restore.ts';
import { auditMedia } from '../scripts/media-audit.ts';

const video=Buffer.from('synthetic MP4'),cover=Buffer.from('synthetic JPEG');
const descriptor={
  video:{key:'a'.repeat(48)+'.mp4',bytes:video.length},
  cover:{key:'b'.repeat(48)+'.jpg',bytes:cover.length},
  width:720,height:1280,durationMs:30000,hasAudio:true,
};
const clipId=randomUUID(), tag=createHash('sha256').update(clipId).digest('hex');
const message={clip_id:clipId,clip_tag:tag,clip_data:JSON.stringify(descriptor),recalled:false,origin:'human',
  body_type:'text',body:'[视频]',attachment_id:null,reply_policy:'human-only'};

test('只收完整人类短片，拒收半列、撤回、重号、路径、越界与夹带内容',()=>{
  assert.equal(archivedClip({body:'[视频]'}),null);
  assert.equal(archivedClip({...message,clip_id:null,clip_data:null,clip_tag:null}),null);
  const recalled={...message,recalled:true,body:'消息已撤回',clip_id:null,clip_data:null};
  assert.equal(archivedClip(recalled),null);
  assert.throws(()=>archivedClip({...recalled,clip_tag:'bad'}));
  assert.deepEqual(archivedClip(message),{id:message.clip_id,video:descriptor.video,cover:descriptor.cover});
  const invalid=[
    {clip_id:null},{clip_tag:null},{clip_tag:'a'.repeat(64)},{clip_data:null},{clip_id:'invalid'},{clip_data:'{'},{recalled:true},{origin:'ai'},
    {body_type:'image'},{body:'text'},{attachment_id:randomUUID()},{reply_policy:'allow-ai'},
  ];
  for(const override of invalid) assert.throws(()=>archivedClip({...message,...override}));
  for(const override of [
    {video:{...descriptor.video,key:'../file.mp4'}},{video:{...descriptor.video,bytes:12*1024**2+1}},
    {cover:descriptor.video},{cover:{...descriptor.cover,bytes:512*1024+1}},{cover:{...descriptor.cover,bytes:0}},
    {width:719},{height:1282},{width:722},{hasAudio:1},{durationMs:0},{durationMs:30001},{hidden:'extra'},
  ]) assert.throws(()=>archivedClip({...message,clip_data:JSON.stringify({...descriptor,...override})}));
  const inventory=new ClipInventory();
  inventory.files(message);
  assert.throws(()=>inventory.files(message));
  assert.throws(()=>inventory.files(recalled));
  assert.throws(()=>inventory.files({body:'mixed legacy'}));
});

const supplement='ALTER TABLE messages ADD COLUMN IF NOT EXISTS clip_id uuid, ADD COLUMN IF NOT EXISTS clip_data text, ADD COLUMN IF NOT EXISTS clip_tag text;';
test('跨页短片快照、增量、撤回、离线审计与旧格式恢复仅使用合成记录',async t=>{
  const root=await mkdtemp(join(tmpdir(),'nf-clip-archive-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const media=join(root,'media');
  await mkdir(media);
  const db=await PGlite.create();
  const snap=async(name:string)=>{
    const dir=join(root,name);
    await mkdir(dir);
    await exportRoom(db,media,dir);
    return readFile(join(dir,'room.jsonl'),'utf8');
  };
  let manifest:string;
  try {
    await db.exec(schema);
    await createAccounts(db).seedDemo();
    await db.exec(`UPDATE room_sequence SET seq=129;
      INSERT INTO messages(seq,speaker_id,client_message_id,origin,body_type,body,reply_policy)
      SELECT seq,'a',gen_random_uuid(),'human','text','[视频]','human-only' FROM generate_series(1,129) seq`);
    const before=await snap('before');
    // A literal "[视频]" is legal text. Exercise actual pre-migration rows.
    const old=before.trimEnd().split('\n').map(line=>{
      const item=JSON.parse(line);
      if(item.table==='messages') for(const row of item.rows){delete row.clip_id;delete row.clip_data;delete row.clip_tag;}
      return JSON.stringify(item)+'\n';
    }).join('');
    await writeFile(join(root,'before','room.jsonl'),old);
    await db.exec(supplement);
    await db.exec(`CREATE TABLE IF NOT EXISTS video_gc(video_key text,cover_key text);
      CREATE TABLE IF NOT EXISTS video_tickets(id uuid);`);
    await db.query('UPDATE messages SET clip_id=$1,clip_data=$2,clip_tag=$3 WHERE seq=129',[message.clip_id,message.clip_data,tag]);
    const mp4=join(media,descriptor.video.key),jpg=join(media,descriptor.cover.key);
    await writeFile(mp4,video);
    assert.equal((await auditMedia(db,media)).missing_files,1);
    await assert.rejects(snap('missing'));
    await symlink(mp4,jpg);
    assert.equal((await auditMedia(db,media)).nonregular_references,1);
    await assert.rejects(snap('linked'));
    await unlink(jpg);
    await writeFile(jpg,'short');
    assert.equal((await auditMedia(db,media)).wrong_size_files,1);
    await assert.rejects(snap('short'));
    await writeFile(jpg,cover);
    const clean=await auditMedia(db,media);
    assert.equal(clean.orphan_files+clean.unexpected_entries+clean.message_reference_errors,0);
    manifest=await snap('sent');
    assert.ok(manifest.includes(clipFeature));
    assert.match(manifest,/\{"end":1,"videoClips":1,"videoTags":1\}\n$/);
    assert.doesNotMatch(manifest,/video_tickets|video_gc/);
    assert.deepEqual((await readdir(join(root,'sent','media'))).sort(),[descriptor.video.key,descriptor.cover.key]);
    await db.exec(`UPDATE messages SET clip_id=NULL,clip_data=NULL,recalled=true,body='消息已撤回' WHERE seq=129`);
    await db.query('INSERT INTO video_gc(video_key,cover_key) VALUES ($1,$2) ON CONFLICT DO NOTHING',[descriptor.video.key,descriptor.cover.key]);
    const pending=await auditMedia(db,media);
    assert.equal(pending.pending_video_files,2);
    assert.equal(pending.orphan_files+pending.unexpected_entries+pending.missing_files,0);
    const after=await snap('after');
    assert.match(after,/\{"end":1,"videoClips":0,"videoTags":1\}\n$/);
    assert.ok(after.includes(tag) && !after.includes(message.clip_id));
    assert.doesNotMatch(after,/video_gc|video_tickets|\.mp4|\.jpg/);
    assert.deepEqual(await readdir(join(root,'after','media')),[]);
    await unlink(mp4);await unlink(jpg);
    assert.equal((await auditMedia(db,media)).pending_video_files,0);
  } finally {await db.close();}

  const tool=join(process.cwd(),'infra/archive/incremental.py');
  await promisify(execFile)('bash',['-euo','pipefail','-c',`
    mkdir vault
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=temporary -keyout vault/recovery.key -out vault/recipient.pem 2>/dev/null
    python3 -I "$1" pack sent vault/v2 vault/recipient.pem room-20261213000001
    python3 -I "$1" pack after vault/v2 vault/recipient.pem room-20261213000002
    python3 -I "$1" restore vault room-20261213000001 sent-unpacked
    python3 -I "$1" restore vault room-20261213000002 after-unpacked
  `,'archive-test',tool],{cwd:root});
  assert.deepEqual(await readdir(join(root,'after-unpacked','media')),[]);
  const sent=join(root,'sent-unpacked');
  const file=join(sent,'room.jsonl');
  assert.equal(await readFile(file,'utf8'),manifest);

  // This candidate can run independently before the separate business migration.
  // On integration use the live schema and no monkey patch.
  if(!schema.includes('clip_tag')){
    await assert.rejects(restore(sent,join(root,'pre-migration')));
    const original=PGlite.prototype.exec;
    t.mock.method(PGlite.prototype,'exec',function(this:PGlite,...args:Parameters<typeof original>){
      if(args[0]===schema) args[0]+=supplement;
      return original.apply(this,args);
    });
  }
  for(const [name,text] of [
    ['wrong-tag',manifest.replace(tag,'0'.repeat(64))],
    ['bad-tag-count',manifest.replace('"videoTags":1','"videoTags":2')],
    ['bad-count',manifest.replace('"videoClips":1','"videoClips":2')],
    ['ungated',manifest.replace('{"requires":"video-clips-v1"}\n','')],
    ['old-trailer',manifest.replace(',"videoClips":1','')],
    ['missing-column',manifest.replace('"clip_id":null,','')],
  ]){
    assert.notEqual(text,manifest);
    await writeFile(file,text);
    await assert.rejects(restore(sent,join(root,name)));
  }
  await writeFile(file,manifest);
  for(const part of ['before','sent-unpacked','after-unpacked']){
    const dest=join(root,part+'-restored');
    await restore(join(root,part),dest);
    assert.equal((await readdir(dest)).includes('.requires-clips-v1'),part!=='before');
    const restored=await PGlite.create(join(dest,'db'));
    try{
      const {rows:[row]}=await restored.query('SELECT clip_id,clip_data,clip_tag,recalled FROM messages WHERE seq=129');
      const live=part==='sent-unpacked';
      assert.deepEqual(row,{clip_tag:part==='before'?null:tag,clip_id:live?message.clip_id:null,clip_data:live?message.clip_data:null,recalled:part==='after-unpacked'});
      if(schema.includes('clip_tag')){
        for(const table of ['video_gc','video_tickets']){
          assert.equal((await restored.query('SELECT 1 FROM '+table+' LIMIT 1')).rows.length,0);
        }
        if(part!=='before'){
          await assert.rejects(restored.query('UPDATE messages SET clip_tag=$1 WHERE seq=128',[tag]),
            (err:unknown)=>(err as {code?:string}).code==='23505');
        }
      }
      const files=join(dest,'media');
      if(live){
        assert.deepEqual(await readFile(join(files,descriptor.video.key)),video);
        assert.deepEqual(await readFile(join(files,descriptor.cover.key)),cover);
      }else assert.deepEqual(await readdir(files),[]);
    }finally{await restored.close();}
  }
});
