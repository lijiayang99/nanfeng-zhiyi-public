import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { inspectFile } from './inspect.ts';
import { rejectVideo, ShortVideoError, videoLimits } from './mp4.ts';
import { runTool, type Work } from './tool.ts';

export { ShortVideoError, videoLimits };

export type VideoOptions = {
  /** Absolute private scratch directory assigned by the worker, never by a client. */
  workRoot: string;
  /** Internal worker only. Input descriptor 0, output descriptors 3 and 4. */
  anonymous?: boolean;
  signal?: AbortSignal;
  /** Local policy may tighten, but never increase, the built-in ceilings. */
  timeoutMs?: number;
  maxVideoBytes?: number;
};
type Info = Awaited<ReturnType<typeof inspectFile>>;
let busy = false;

function lower(value: number | undefined, limit: number) {
  if (value === undefined) return limit;
  if (!Number.isSafeInteger(value) || value <= 0 || value > limit) rejectVideo('limit');
  return value;
}

async function processVideo<T>(input: Buffer, options: VideoOptions,
  finish: (work: Work, info: Info, maxBytes: number) => Promise<T>): Promise<T> {
  if (busy) rejectVideo('busy');
  if (!Buffer.isBuffer(input) || !input.length) rejectVideo();
  if (input.length > videoLimits.inputBytes) rejectVideo('limit');
  if (!isAbsolute(options.workRoot)) rejectVideo('worker');
  const maxBytes = lower(options.maxVideoBytes, videoLimits.outputBytes);
  const ms = lower(options.timeoutMs, videoLimits.timeoutMs);
  const deadline = performance.now() + ms;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), ms);
  const stop = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  function check() {
    if (options.signal?.aborted) rejectVideo('canceled');
    if (stop.aborted || performance.now() >= deadline) rejectVideo('timeout');
  }
  busy = true;
  try {
    check();
    if(options.anonymous){
      const work={dir:options.workRoot,check,stop,anonymous:true};
      const info=await inspectFile(work,'source.mp4',input);
      check();
      const result=await finish(work,info,maxBytes);
      check();
      return result;
    }
    const bytes = Buffer.from(input);
    const dir = await mkdtemp(join(options.workRoot, 'nf-clip-'));
    try {
      check();
      await writeFile(join(dir, 'source.mp4'), bytes, { mode: 0o600, flag: 'wx' });
      const work = { dir, check, stop };
      const info = await inspectFile(work, 'source.mp4', bytes);
      check();
      const result = await finish(work, info, maxBytes);
      check();
      return result;
    } finally {
      try { await rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
      catch { rejectVideo('cleanup'); }
    }
  } catch (error) {
    if (error instanceof ShortVideoError) throw error;
    rejectVideo('worker');
  } finally {
    clearTimeout(timer);
    busy = false;
  }
}

export function probeShortVideo(input: Buffer, options: VideoOptions) {
  return processVideo(input, options, async (_, info) => info);
}

function fit({ width, height }: Info, longest: number, shortest: number) {
  const ratio = Math.min(1, longest / Math.max(width, height), shortest / Math.min(width, height));
  const even = (size: number) => 2 * Math.floor(size * ratio / 2);
  return { width: even(width), height: even(height) };
}

async function output(work: Work, name: 'clip.mp4' | 'cover.jpg', maxBytes: number) {
  work.check();
  const path = work.anonymous ? '/proc/self/fd/'+(name==='clip.mp4'?3:4) : join(work.dir, name);
  const file = await stat(path);
  if (!file.isFile() || file.size === 0 || file.size > maxBytes) rejectVideo('limit');
  return readFile(path);
}

const strip = ['-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
  '-sn', '-dn', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-threads:v', '1'];

export function normalizeShortVideo(input: Buffer, options: VideoOptions) {
  return processVideo(input, options, async (work, source, maxBytes) => {
    const size = fit(source, 1280, 720);
    // Reserve CPU for decoding long 1080p sources on the single-core quota.
    // Keep the resolution, frame count, bitrate cap and all inspections intact.
    const preset = source.frames * source.width * source.height > 1_000_000_000 ? 'ultrafast' : 'veryfast';
    await runTool(work, 'source.mp4', [
      '-map', '0:v:0', '-map', '0:a:0?', ...strip,
      '-vf', 'scale=' + size.width + ':' + size.height + ':flags=bicubic,setsar=1,format=yuv420p',
      '-c:v', 'libx264', '-preset', preset, '-tune', 'zerolatency', '-crf', '23', '-maxrate', '2600k', '-bufsize', '2600k',
      '-bsf:v', 'filter_units=remove_types=6', '-fps_mode', 'passthrough',
      ...(source.hasAudio ? ['-c:a', 'aac', '-af', 'atrim=duration=' + source.audioSeconds,
        '-b:a', '96000', '-threads:a', '1', '-flags:a', '+bitexact'] : []),
      '-movflags', '+faststart', '-f', 'mp4', 'clip.mp4',
    ], maxBytes);
    const video = await output(work, 'clip.mp4', maxBytes);
    const info = await inspectFile(work, 'clip.mp4', video);
    if (!info.fastStart || info.rotation !== 0 || info.width !== size.width || info.height !== size.height ||
        info.hasAudio !== source.hasAudio || info.frames !== source.frames ||
        Math.abs(info.videoSeconds - source.videoSeconds) > 0.002 ||
        Math.abs(info.audioSeconds - source.audioSeconds) > 0.03) rejectVideo();
    const thumbnail = fit(info, 480, 480);
    await runTool(work, 'clip.mp4', [
      '-map', '0:v:0', ...strip, '-an', '-frames:v', '1',
      '-vf', 'scale=' + thumbnail.width + ':' + thumbnail.height + ':flags=bicubic,setsar=1',
      '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2', '-update', '1', 'cover.jpg',
    ], videoLimits.coverBytes);
    const cover = await output(work, 'cover.jpg', videoLimits.coverBytes);
    if (cover.length < 4 || cover.readUInt16BE() !== 0xffd8 || cover.readUInt16BE(cover.length-2) !== 0xffd9) {
      rejectVideo();
    }
    return { video, cover, info };
  });
}
