import {fileURLToPath} from 'node:url';
import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { rejectVideo } from './mp4.ts';

export type Work = {
  dir: string;
  anonymous?:boolean;
  check: () => void;
  stop: AbortSignal;
};
export type Input = 'source.mp4' | 'clip.mp4';

// Only internal, constant argument templates may call this function. The caller
// supplies bytes, never a path, protocol, filter or other command-line option.
export async function runTool(work: Work, name: Input, args: string[], outputBytes = 0) {
  work.check();
  const source = await open(work.anonymous?'/proc/self/fd/'+(name==='source.mp4'?0:3):join(work.dir,name),'r');
  try {
    work.check();
    // Only the isolated JS distribution uses the private, signed package set.
    // Its path never comes from a request or environment variable.
    const tool=outputBytes?'ffmpeg':'ffprobe';
    const codec=fileURLToPath(new URL('../../../codec/',import.meta.url));
    const command=import.meta.url.endsWith('.js')
      ? ['/usr/bin/env','LD_LIBRARY_PATH='+join(codec,'lib'),join(codec,'bin',tool)]
      : [join('/usr/bin',tool)];
    const target=work.anonymous && outputBytes?(args.at(-1)==='clip.mp4'?3:4):undefined;
    const child = spawn('/usr/bin/setpriv', [
      '--no-new-privs','--pdeathsig','KILL','--','/usr/bin/prlimit',
      '--as=536870912', '--core=0', '--nofile=48', '--cpu=30', '--fsize=' + outputBytes, '--',
      ...command, '-loglevel', 'error', '-hide_banner', '-max_alloc', '33554432',
      ...(outputBytes ? ['-nostdin', '-xerror', '-filter_threads', '1', '-filter_complex_threads', '1'] : []),
      '-err_detect', 'explode', '-threads', '1', '-max_streams', '2', '-max_pixels', '2073600',
      '-protocol_whitelist', 'fd', '-format_whitelist', 'mov', '-codec_whitelist', name==='source.mp4'?'h264,hevc,aac':'h264,aac', '-f', 'mov',
      '-fd', '0', '-enable_drefs', '0', '-use_absolute_path', '0', '-i', 'fd:',
      ...(target ? ['-y',...args.slice(0,-1),'/proc/self/fd/3'] : args),
    ], {
      cwd: work.dir, stdio: [source.fd, 'pipe', 'pipe',target??'ignore'],
      env: { PATH: '/usr/bin', LANG: 'C', HOME: work.dir, TMPDIR: work.dir, OPENBLAS_NUM_THREADS: '1', MALLOC_ARENA_MAX: '1' },
    });
    const chunks: Buffer[] = [];
    let length = 0, diagnostic = false, failed = false, overflow = false;
    const kill = () => { child.kill('SIGKILL'); };
    const closed = new Promise<[number | null, NodeJS.Signals | null]>(resolve => {
      child.once('close', (code, signal) => resolve([code, signal]));
      child.on('error', () => { failed = true; });
      const ioError = () => { failed = true; kill(); };
      child.stdout!.on('error', ioError);
      child.stderr!.on('error', ioError);
      child.stdout!.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) {
          overflow = true;
          kill();
        } else chunks.push(chunk);
      });
      // Never retain or expose FFmpeg's diagnostics. Even a successful probe
      // that reports a decoding error must be treated as invalid.
      child.stderr!.on('data', () => { diagnostic = true; kill(); });
    });
    work.stop.addEventListener('abort', kill, { once: true });
    if (work.stop.aborted) kill();
    const [code, signal] = await closed;
    work.stop.removeEventListener('abort', kill);
    work.check();
    if (failed || code === 126 || code === 127) rejectVideo('worker');
    if (overflow || signal === 'SIGXFSZ') rejectVideo('limit');
    // The hard CPU ceiling can kill a valid transcode. Keep its upload retryable.
    // A deliberate kill after a decoder diagnostic still rejects invalid input.
    if (!diagnostic && (signal === 'SIGXCPU' || signal === 'SIGKILL')) rejectVideo('timeout');
    if (diagnostic || code !== 0) rejectVideo();
    return Buffer.concat(chunks);
  } finally {
    await source.close();
  }
}
