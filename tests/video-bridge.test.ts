import assert from 'node:assert/strict';
import fs,{link,lstat,mkdir,readFile,readdir,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test,type TestContext} from 'node:test';
import {requireClipReader} from '../apps/server/video/floor.ts';
import {across,fixture,synthetic} from './video-bridge.mount.ts';

const mode={mode:0o600};
function cross(t:TestContext){
  const actual=fs.link;
  const mock=t.mock.method(fs,'link',async(from:string,to:string)=>{
    if(from.includes('/pending/'))throw Object.assign(Error('cross mount'),{code:'EXDEV'});
    return actual(from,to);
  });
  syncBuiltinESMExports();
  t.after(()=>{mock.mock.restore();syncBuiltinESMExports();});
}
async function setup(t:TestContext){
  const f=await fixture(tmpdir(),tmpdir());
  t.after(f.cleanup);
  return f;
}
test('模拟 EXDEV 后复制成片、提交、重复发送、快照和撤回均完整',async t=>{
  cross(t);
  assert.equal((await across(tmpdir(),tmpdir())).clean,true);
});
test('同挂载保留原 inode，原版残留的部分硬链接仍可提交',async t=>{
  const f=await setup(t);
  const x=await f.stage();
  const src=join(x.input,'movie');
  await link(src,x.video);
  const original=(await stat(src)).ino;
  assert.equal((await f.delivery.publish(f.user,x.t)).state,'inserted');
  assert.equal((await stat(x.video)).ino,original);
  await assert.rejects(lstat(f.pins),{code:'ENOENT'});
});
test('复制中断后按原编号重试，部分硬链接未提交时只清自己的文件',async t=>{
  cross(t);
  const f=await setup(t);
  const x=await f.stage();
  await requireClipReader(f.state);
  await mkdir(f.pins,{mode:0o700});
  await mkdir(x.folder,{mode:0o700});
  await writeFile(join(x.folder,'movie.part'),synthetic.video.subarray(0,743),mode);
  const snapshot=join(f.a,'during');
  await mkdir(snapshot,{mode:0o700});
  await f.db.snapshot(f.media,snapshot);
  assert.deepEqual(await readdir(join(snapshot,'media')),[]);
  assert.doesNotMatch(await readFile(join(snapshot,'room.jsonl'),'utf8'),/clip-pin|movie\.part/);
  assert.equal((await f.delivery.publish(f.user,x.t)).state,'inserted');
  const y=await f.stage();
  await mkdir(f.pins,{mode:0o700});
  await mkdir(y.folder,{mode:0o700});
  await writeFile(join(y.folder,'movie'),synthetic.video,mode);
  await writeFile(join(y.folder,'poster'),synthetic.cover,mode);
  await link(join(y.folder,'movie'),y.video);
  await writeFile(y.cover,'foreign',mode);
  assert.deepEqual(await f.delivery.reconcile({live:true}),{kept:1,cleaned:0,invalid:0});
  await assert.rejects(stat(y.video),{code:'ENOENT'});
  assert.equal(await readFile(y.cover,'utf8'),'foreign');
  await assert.rejects(f.delivery.publish(f.user,y.t),{code:'EEXIST'});
  await assert.rejects(stat(y.video),{code:'ENOENT'});
  assert.equal((await f.db.videoDecision(f.user,y.t,{kind:'cancel'})).state,'cancelled');
  assert.deepEqual(await f.delivery.reconcile(),{kept:0,cleaned:1,invalid:0});
  assert.equal(await readFile(y.cover,'utf8'),'foreign');
  await unlink(y.cover);
  assert.ok(await f.ops.beforeCold());
});
test('双链接后事务中断与提交后丢回执可分辨，保留已入库媒体，撤回后不复活',async t=>{
  cross(t);
  const f=await setup(t);
  const decide=f.db.videoDecision;
  let fail='before';
  f.db.videoDecision=async(d,ticket,op)=>{
    if(op.kind!=='publish')return decide(d,ticket,op);
    if(fail==='before'){
      await op.promote();
      throw Error('interrupted');
    }
    const result=await decide(d,ticket,op);
    if(fail==='after')throw Error('lost_ack');
    return result;
  };
  const x=await f.stage();
  await assert.rejects(f.delivery.publish(f.user,x.t),/interrupted/);
  assert.equal((await readdir(f.media)).length,2);
  assert.equal((await f.db.history(null,null)).messages.length,0);
  assert.ok(await f.ops.beforeCold());
  assert.deepEqual(await readdir(f.media),[]);
  assert.ok(await f.delivery.hasReceipt(x.t.id));
  fail='after';
  await assert.rejects(f.delivery.publish(f.user,x.t),/lost_ack/);
  assert.equal((await f.delivery.publish(f.user,x.t)).state,'existing');
  assert.equal((await f.db.history(null,null)).messages.length,1);
  await f.ops.begin();
  assert.deepEqual(await readFile(x.video),synthetic.video);
  assert.deepEqual(await readFile(x.cover),synthetic.cover);
  assert.deepEqual(await readdir(f.pending),[]);
  await assert.rejects(stat(f.pins),{code:'ENOENT'});
  const y=await f.stage();
  await assert.rejects(f.delivery.publish(f.user,y.t),/lost_ack/);
  const recall=await f.db.recall(f.user,2);
  assert.ok(typeof recall==='object'&&recall.changed);
  assert.ok(await f.ops.beforeCold());
  await assert.rejects(stat(y.video),{code:'ENOENT'});
  await assert.rejects(stat(y.cover),{code:'ENOENT'});
  assert.equal((await f.delivery.publish(f.user,y.t)).state,'recalled');
  assert.deepEqual(await readFile(x.video),synthetic.video);
});
test('异常残留阻断冷备，内容、链接与未知目录均保留，不覆盖同名文件',async t=>{
  const f=await setup(t);
  const x=await f.stage();
  await mkdir(f.pins,{mode:0o700});
  await mkdir(x.folder,{mode:0o700});
  const bad=join(x.folder,'movie');
  await writeFile(bad,Buffer.alloc(synthetic.video.length,66),mode);
  await assert.rejects(f.ops.beforeCold(),/clip_reconcile_failed/);
  await assert.rejects(f.delivery.publish(f.user,x.t),/invalid_hash/);
  assert.equal((await readFile(bad))[0],66);
  await unlink(bad);
  await symlink(join(x.input,'movie'),bad);
  await assert.rejects(f.ops.beforeCold());
  assert.ok((await lstat(bad)).isSymbolicLink());
  await unlink(bad);
  // Even a byte-for-byte identical movie cannot suppress an unknown hard link.
  const foreign=join(f.a,'foreign');
  await writeFile(foreign,synthetic.video,mode);
  await link(foreign,bad);
  await assert.rejects(f.ops.beforeCold(),/clip_reconcile_failed/);
  await assert.rejects(f.delivery.publish(f.user,x.t),/unknown_pin_link/);
  assert.equal((await stat(foreign)).nlink,2);
  await unlink(bad);
  await writeFile(join(x.folder,'movie.part'),'bad prefix',mode);
  await assert.rejects(f.ops.beforeCold());
  assert.equal(await readFile(join(x.folder,'movie.part'),'utf8'),'bad prefix');
  await unlink(join(x.folder,'movie.part'));
  await writeFile(join(x.folder,'unknown'),'unchanged',mode);
  await assert.rejects(f.ops.beforeCold());
  assert.equal(await readFile(join(x.folder,'unknown'),'utf8'),'unchanged');
  assert.deepEqual(await readdir(f.media),[]);
  assert.ok(await f.delivery.hasReceipt(x.t.id));
});

test('复制完成后两名同存可恢复，提交后被替换的媒体保留现场',async t=>{
  cross(t);
  const f=await setup(t);
  const x=await f.stage();
  await mkdir(f.pins,{mode:0o700});
  await mkdir(x.folder,{mode:0o700});
  const stage=join(x.folder,'movie');
  await writeFile(stage+'.part',synthetic.video,mode);
  await link(stage+'.part',stage);
  const decide=f.db.videoDecision;
  f.db.videoDecision=async(d,ticket,op)=>{
    const outcome=await decide(d,ticket,op);
    if(op.kind==='publish')throw Error('lost_ack');
    return outcome;
  };
  await assert.rejects(f.delivery.publish(f.user,x.t),/lost_ack/);
  await assert.rejects(stat(stage+'.part'),{code:'ENOENT'});
  await unlink(x.video);
  await writeFile(x.video,Buffer.alloc(synthetic.video.length,78),mode);
  await assert.rejects(f.ops.beforeCold(),/clip_reconcile_failed/);
  assert.equal((await readFile(x.video))[0],78);
  assert.deepEqual(await readFile(stage),synthetic.video);
  assert.ok(await f.delivery.hasReceipt(x.t.id));
  await unlink(x.video);
  await link(stage,x.video);
  assert.ok(await f.ops.beforeCold());
  assert.deepEqual(await readFile(x.video),synthetic.video);
  await assert.rejects(stat(f.pins),{code:'ENOENT'});
});
