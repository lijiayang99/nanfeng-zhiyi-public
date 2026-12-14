import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { normalizeShortVideo, probeShortVideo, ShortVideoError, videoLimits } from '../apps/server/video/normalize.ts';

// Explicit, offline Linux suite. An unavailable codec or tool fails acceptance.

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'nf-video-test-'));
  const workRoot = join(dir, 'worker');
  mkdirSync(workRoot, { mode: 0o700 });
  const clean = () => assert.deepEqual(readdirSync(workRoot), []);
  t.after(() => {
    try { clean(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  function run(tool: 'ffmpeg' | 'ffprobe', args: string[]) {
    const result = spawnSync('/usr/bin/' + tool, ['-v', 'error', ...args], {
      cwd: dir, timeout: 15000, env: { HOME: dir, TMPDIR: dir, OPENBLAS_NUM_THREADS: '1' },
    });
    assert.equal(result.status, 0, result.stderr?.toString() ?? result.error?.message);
    return result.stdout.toString();
  }
  function make(name: string, args: string[]) {
    run('ffmpeg', ['-nostdin', ...args, '-threads', '1', name]);
    return readFileSync(join(dir, name));
  }
  const source = (params = '320x180:r=24:d=1') => ['-f', 'lavfi', '-i', 'testsrc2=size=' + params];
  const sound = ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1:sample_rate=44100'];
  const clip = (params?: string) => make('input.mp4', [...source(params), '-c:v', 'libx264']);
  function verify(name: string, bytes: Buffer) {
    writeFileSync(join(dir, name), bytes);
    run('ffmpeg', ['-nostdin', '-xerror', '-i', name, '-f', 'null', '-']);
    return JSON.parse(run('ffprobe', ['-show_streams', '-show_format', '-show_chapters', '-of', 'json', name]));
  }
  return { clean, source, sound, make, clip, verify, options: { workRoot } };
}

async function rejects(promise: Promise<unknown>, ...codes: ShortVideoError['code'][]) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ShortVideoError);
    assert.equal(error.message, error.code);
    assert.ok(codes.includes(error.code), '意外错误 ' + error.code);
    return true;
  });
}

test('带声 MP4 重新编码，输出可解码，清除自定义位置、标题、轨道标签和 SEI', async t => {
  const { make, source, sound, options, verify } = fixture(t);
  const input = make('original.mp4', [...source(), ...sound, '-c:v', 'libx264', '-c:a', 'aac',
    '-metadata', 'title=TEST_PRIVATE', '-metadata', 'location=+10.5678+023.8765/',
    '-metadata:s:v', 'handler_name=TEST_PRIVATE_VIDEO', '-metadata:s:a', 'handler_name=TEST_PRIVATE_AUDIO']);
  const original = verify('with-metadata.mp4', input);
  assert.match(original.format.tags.location, /10[.]5678/);
  assert.ok(input.includes('TEST_PRIVATE') && input.includes('x264 - core'));
  const result = await normalizeShortVideo(input, options);
  assert.ok(result.video.length <= videoLimits.outputBytes && result.cover.length <= videoLimits.coverBytes);
  for (const needle of ['TEST_PRIVATE', '10.5678', 'x264 - core']) {
    assert.ok(!result.video.includes(needle) && !result.cover.includes(needle));
  }
  assert.ok(result.video.indexOf('moov') < result.video.indexOf('mdat'));
  const movie = verify('check.mp4', result.video);
  const cover = verify('check.jpg', result.cover);
  assert.equal(movie.streams.length, 2);
  assert.equal(movie.streams[0].codec_name, 'h264');
  assert.equal(movie.streams[0].pix_fmt, 'yuv420p');
  assert.equal(movie.streams[0].nb_frames, '24');
  assert.equal(movie.streams[1].codec_name, 'aac');
  assert.equal(Number(movie.format.duration), 1);
  assert.deepEqual(movie.chapters, []);
  assert.ok(!Object.keys(movie.format.tags).some(k => k.startsWith('location') || k === 'title'));
  assert.equal(cover.streams[0].codec_name, 'mjpeg');
  assert.deepEqual([cover.streams[0].width, cover.streams[0].height], [320, 180]);
  t.diagnostic('带声样本字节数 ' + [input.length, result.video.length, result.cover.length].join(' / '));
});

test('带旋转标记的静音 1920×1080 缩至竖屏，封面方向一致', async t => {
  const { clip, make, options, verify } = fixture(t);
  clip('1920x1080:r=10:d=0.3');
  const input = make('portrait.mp4', ['-display_rotation:v:0', '90', '-i', 'input.mp4', '-c', 'copy']);
  const info = await probeShortVideo(input, options);
  assert.equal(Math.abs(info.rotation), 90);
  const result = await normalizeShortVideo(input, options);
  const movie = verify('check.mp4', result.video);
  const cover = verify('check.jpg', result.cover);
  assert.equal(movie.streams.length, 1);
  assert.deepEqual([movie.streams[0].width, movie.streams[0].height, result.info.rotation], [720, 1280, 0]);
  assert.deepEqual([cover.streams[0].width, cover.streams[0].height], [270, 480]);
});

test('恰好 30 秒 30 fps 的 900 帧样本全部保留', async t => {
  const { source, make, options } = fixture(t);
  const input = make('long.mp4', [...source('64x48:r=30:d=30'), '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=30:sample_rate=48000', '-ac', '2', '-c:a', 'aac', '-c:v', 'libx264']);
  const result = await normalizeShortVideo(input, options);
  assert.equal(result.info.hasAudio, true);
  assert.equal(result.info.frames, 900);
  assert.equal(result.info.durationMs, 30000);
});

test('拒绝外部引用、清单、伪装、错位、损坏负载和截断', async t => {
  const { clip, clean, options } = fixture(t);
  const input = clip();
  for (const body of ['#EXTM3U\n#EXTINF:1\nhttps://example.invalid/clip.mp4', 'file:///never-read', 'not-a-video']) {
    await rejects(probeShortVideo(Buffer.from(body), options), 'invalid', 'unsupported');
  }
  for (const marker of ['url ', 'stco', 'mdat', 'avc1']) {
    const modified = Buffer.from(input);
    const position = marker === 'avc1' ? modified.lastIndexOf(marker) : modified.indexOf(marker);
    assert.ok(position > 0);
    if (marker === 'url ') modified.writeUInt32BE(0, position + 4);
    if (marker === 'stco') modified.writeUInt32BE(0, position + 12);
    if (marker === 'mdat') modified.fill(0, position + 4, position + 2048);
    if (marker === 'avc1') modified.write('hvc1', position);
    await rejects(normalizeShortVideo(modified, options), 'invalid', 'unsupported');
    clean();
  }
  await rejects(probeShortVideo(input.subarray(0, input.length - 1), options), 'invalid');
});

test('拒绝纯音频、双画面、多声道及分片 MP4', async t => {
  const { make, source, sound, options } = fixture(t);
  const inputs = [
    make('audio.mp4', [...sound, '-c:a', 'aac']),
    make('two.mp4', [...source(), '-map', '0:v:0', '-map', '0:v:0', '-c:v', 'libx264']),
    make('channels.mp4', [...source(), ...sound, '-ac', '6', '-c:a', 'aac', '-c:v', 'libx264']),
    make('parts.mp4', [...source(), '-c:v', 'libx264', '-movflags', '+frag_keyframe+empty_moov']),
  ];
  for (const bytes of inputs) await rejects(probeShortVideo(bytes, options), 'unsupported', 'invalid');
});

test('拒绝超长、超宽、高帧率和超大输入', async t => {
  const { make, source, options } = fixture(t);
  await rejects(probeShortVideo(Buffer.alloc(videoLimits.inputBytes + 1), options), 'limit');
  for (const [index, params] of ['32x32:r=1:d=31', '1922x96:r=5:d=0.4', '64x64:r=60:d=0.1'].entries()) {
    const input = make(index + '.mp4', [...source(params), '-c:v', 'libx264']);
    await rejects(probeShortVideo(input, options), 'limit');
  }
});

test('进程内拒绝积压，取消、超时和输出过大均清理并释放名额', async t => {
  const { clip, clean, options } = fixture(t);
  const input = clip();
  const controller = new AbortController();
  const running = normalizeShortVideo(input, { ...options, signal: controller.signal });
  await rejects(probeShortVideo(input, options), 'busy');
  setTimeout(() => controller.abort(), 15);
  await rejects(running, 'canceled');
  clean();
  await rejects(probeShortVideo(input, { ...options, signal: controller.signal }), 'canceled');
  await rejects(normalizeShortVideo(input, { ...options, timeoutMs: 1 }), 'timeout');
  clean();
  await rejects(normalizeShortVideo(input, { ...options, maxVideoBytes: 1024 }), 'limit');
  clean();
  const probe = await probeShortVideo(input, options);
  assert.equal(probe.frames, 24);
});

test('嵌套清单地址写入 dref 后在容器层拒绝，伪造帧时间不能通过', async t => {
  const { clip, options } = fixture(t);
  const valid = clip();
  const address = Buffer.from('https://example.invalid/never.m3u8\0');
  const entry = valid.indexOf('url ');
  // The fixture stores moov after mdat, so growing dref leaves chunks in place.
  assert.ok(entry > valid.indexOf('mdat'));
  const modified = Buffer.concat([valid.subarray(0, entry + 8), address, valid.subarray(entry + 8)]);
  for (const name of ['moov', 'trak', 'mdia', 'minf', 'dinf', 'dref', 'url ']) {
    const at = modified.indexOf(name) - 4;
    assert.ok(at > 0);
    modified.writeUInt32BE(modified.readUInt32BE(at) + address.length, at);
  }
  modified.writeUInt32BE(0, entry + 4);
  await rejects(probeShortVideo(modified, options), 'unsupported');
  const timing = valid.indexOf('stts');
  assert.ok(timing > 0);
  valid.writeUInt32BE(valid.readUInt32BE(timing + 16) * 100, timing + 16);
  await rejects(probeShortVideo(valid, options), 'invalid', 'limit');
});

test('附图、非直角旋转、非方形像素与 HDR 均拒绝', async t => {
  const { make, source, clip, options } = fixture(t);
  clip();
  make('thumb.jpg', [...source('40x40:r=1:d=1'), '-frames:v', '1']);
  const pic = make('with-cover.mp4', ['-i', 'input.mp4', '-i', 'thumb.jpg', '-map', '0:v:0',
    '-map', '1:v:0', '-disposition:v:1', 'attached_pic', '-c', 'copy']);
  await rejects(probeShortVideo(pic, options), 'invalid', 'unsupported');
  const tilted = make('tilted.mp4', ['-display_rotation:v:0', '45', '-i', 'input.mp4', '-c', 'copy']);
  await rejects(probeShortVideo(tilted, options), 'unsupported');
  const wide = make('wide.mp4', [...source(), '-vf', 'setsar=4/3', '-c:v', 'libx264']);
  await rejects(probeShortVideo(wide, options), 'unsupported');
  const hdr = make('hdr.mp4', [...source(), '-color_trc', 'smpte2084', '-c:v', 'libx264']);
  await rejects(probeShortVideo(hdr, options), 'unsupported');
});

test('合并边界样本保留 30 秒 1080p 双声道内容并缩至 720p', async t => {
  const { make, options } = fixture(t);
  const input = make('solid.mp4', ['-f', 'lavfi', '-i', 'color=navy:size=1920x1080:r=30:d=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30:sample_rate=48000',
    '-c:a', 'aac', '-ac', '2', '-c:v', 'libx264', '-preset', 'ultrafast']);
  const start = performance.now();
  const { video, cover, info } = await normalizeShortVideo(input, options);
  assert.deepEqual([info.width, info.height, info.frames, info.audioSeconds, info.videoSeconds], [1280, 720, 900, 30, 30]);
  t.diagnostic('纯色边界样本字节数 ' + [input.length, video.length, cover.length].join(' / ') +
    '，规范化耗时 ' + Math.ceil(performance.now() - start) + ' ms');
});

const hevc = ['-c:v','libx265','-preset','ultrafast','-x265-params','pools=none:frame-threads=1:log-level=error','-tag:v','hvc1'];
test('MOV 与 HEVC 输入统一转为 H.264 MP4，位置、标题和原始编码信息不随成片交付', async t=>{
  const {make,source,sound,options,verify,clean}=fixture(t);
  for(const [name,codec] of [
    ['avc.mov',['-c:v','libx264']],['hvc1.mov',hevc],['hvc1.mp4',hevc],['hev1.mp4',hevc.slice(0,-2)],
  ] as const){
    const input=make(name,[...source('320x180:r=30:d=1'),...sound,...codec,'-c:a','aac',
      '-metadata','title=NF_PRIVATE_TITLE','-metadata','location=+10.5678+023.8765/']);
    const original=verify('source-'+name,input);
    assert.equal(original.format.tags.title,'NF_PRIVATE_TITLE');
    assert.match(original.format.tags.location,/10[.]5678/);
    const result=await normalizeShortVideo(input,options);
    assert.ok(result.info.fastStart);
    assert.equal(result.info.frames,30);
    assert.equal(result.info.hasAudio,true);
    const movie=verify(name+'.mp4',result.video);
    assert.deepEqual(movie.streams.map((stream:{codec_name:string})=>stream.codec_name),['h264','aac']);
    assert.equal(movie.streams[0].pix_fmt,'yuv420p');
    assert.equal(movie.streams[0].codec_tag_string,'avc1');
    assert.ok(!Object.keys(movie.format.tags).some(k=>k.startsWith('location')||k==='title'));
    for(const needle of ['NF_PRIVATE_TITLE','10.5678','x265 (build','x264 - core'])
      assert.ok(!result.video.includes(needle)&&!result.cover.includes(needle));
    clean();
  }
});

test('无声 HEVC 竖屏 MOV 的方向与封面一致，输出仍由旧版格式检查',async t=>{
  const {make,source,options,verify}=fixture(t);
  make('plain.mov',[...source('640x360:r=30:d=1'),...hevc]);
  const input=make('vertical.mov',['-display_rotation:v:0','90','-i','plain.mov','-c','copy']);
  const {inspectMp4}=await import('../packages/contracts/mp4.ts');
  assert.throws(()=>inspectMp4(input,()=>{throw Error('input');}),/input/);
  const result=await normalizeShortVideo(input,options);
  assert.deepEqual(inspectMp4(result.video,()=>{throw Error('output');}),{hasAudio:false,fastStart:true});
  const movie=verify('vertical.mp4',result.video),cover=verify('still.jpg',result.cover);
  assert.deepEqual([movie.streams[0].width,movie.streams[0].height],[360,640]);
  assert.deepEqual([cover.streams[0].width,cover.streams[0].height],[270,480]);
  assert.equal(movie.streams.length,1);
});

test('拒绝 HEVC Main 10、HDR、改写的编码标记及损坏视频，不产生输出', async t=>{
  const {make,source,options,clean}=fixture(t);
  const valid=make('plain.mov',[...source(),...hevc]);
  const fake=Buffer.from(valid);
  const offset=fake.lastIndexOf('hvc1');
  assert.ok(offset>0);
  fake.write('avc1',offset);
  const broken=Buffer.from(valid);
  const data=broken.indexOf('mdat')+4;
  assert.ok(data>4);
  broken.fill(0,data,data+1024);
  for(const input of [make('main10.mov',[...source(),...hevc,'-pix_fmt','yuv420p10le']),
    make('pq.mov',[...source(),...hevc,'-color_trc','smpte2084']),
    make('hlg.mov',[...source(),...hevc,'-color_trc','arib-std-b67']),
    make('primaries.mov',[...source(),...hevc,'-color_primaries','bt2020']),fake,broken]){
    await rejects(normalizeShortVideo(input,options),'unsupported','invalid');
    clean();
  }
});
