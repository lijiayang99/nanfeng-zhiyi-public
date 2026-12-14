// Explicit local FFmpeg suite. Only generated colour bars and a tone are used.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspectMp4, inspectVideoSource } from '../packages/contracts/mp4.ts';

function reject(code = 'invalid'): never { throw Error(code); }
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'nf-source-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return (container: 'mp4'|'mov', tag: 'avc1'|'hvc1'|'hev1', audio: boolean, extra: string[] = []) => {
    const name = 'sample.' + container;
    const result = spawnSync('/usr/bin/ffmpeg', [
      '-y','-nostdin','-v','error','-f','lavfi','-i','testsrc2=size=160x96:r=24:d=0.25',
      ...(audio ? ['-f','lavfi','-i','sine=sample_rate=44100:duration=0.25','-c:a','aac'] : []),
      '-c:v', ...(tag === 'avc1' ? ['libx264'] : ['libx265','-x265-params','pools=none:log-level=error']),
      '-tag:v',tag,'-threads','1', ...extra, name,
    ], {cwd:dir,timeout:15000,env:{HOME:dir,TMPDIR:dir,OPENBLAS_NUM_THREADS:'1'}});
    assert.equal(result.status,0,result.stderr?.toString() ?? result.error?.message);
    return readFileSync(join(dir,name));
  };
}

test('真实编解码器生成 H.264、HEVC 的 MP4/MOV，分别检查有声、无声与前置索引', t => {
  const make = fixture(t);
  for (const container of ['mp4','mov'] as const) for (const tag of ['avc1','hvc1','hev1'] as const) {
    for (const hasAudio of [false,true]) {
      const fastStart = hasAudio;
      const file = make(container,tag,hasAudio, [
        '-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709',
        ...(fastStart ? ['-movflags','+faststart'] : []),
      ]);
      const quickTime = container === 'mov';
      assert.deepEqual(inspectVideoSource(file,reject),{codec:tag === 'avc1' ? 'h264' : 'hevc',quickTime,hasAudio,fastStart});
      if (!quickTime && tag === 'avc1') assert.deepEqual(inspectMp4(file,reject),{hasAudio,fastStart});
      else assert.throws(() => inspectMp4(file,reject),/unsupported|invalid/);
    }
  }
});

test('真实输入拒绝更改编码名、强改 QuickTime 品牌、分片、额外音轨与 HDR', t => {
  const make = fixture(t);
  function changed(file: Buffer, key: string, replacement: string) {
    const at = file.lastIndexOf(key);
    assert.ok(at > 0);
    const out = Buffer.from(file);
    out.write(replacement,at,'ascii');
    return out;
  }
  const mp4 = make('mp4','avc1',true);
  const fake = Buffer.from(mp4);
  fake.write('qt  ',8,'ascii');
  for (const file of [
    fake, changed(mp4,'avc1','hvc1'), changed(make('mp4','hvc1',true),'hvc1','avc1'),
    make('mov','hvc1',false,['-color_trc','smpte2084','-colorspace','bt2020nc','-color_primaries','bt2020']),
    make('mov','hvc1',false,['-pix_fmt','yuv420p10le']),
    make('mp4','hvc1',true,['-movflags','+frag_keyframe+empty_moov']),
    make('mov','avc1',true,['-map','0:v:0','-map','1:a:0','-map','1:a:0']),
  ]) assert.throws(() => inspectVideoSource(file,reject),/unsupported|invalid/);
});
