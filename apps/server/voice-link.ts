// Local endpoint for one trusted, same-account SSH bridge. No files, cookies,
// message IDs or client-supplied paths are transferred over this channel.
import { KeyObject, randomBytes, verify } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, realpathSync, unlinkSync, type BigIntStats } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import type { Transcribe } from './transcription.ts';

export class VoiceLinkUnavailable extends Error {}
export class VoiceLinkBusy extends Error {}
const hello = Buffer.from('NFVOICE3\n');
const ackLabel = Buffer.from('NFVOICE3/ack\n');
type PublicPin = () => KeyObject | undefined;
const maxAudio = 8 * 1024 * 1024, maxText = 16_000;
const ackMs = 2_000, jobMs = 12_000;
const chunkSize = 64 * 1024;
type Phase = 'hello' | 'idle' | 'ack' | 'checking' | 'sending' | 'receipt' | 'header' | 'text';
type Job = {
  nonce: Buffer; audio?: Buffer; mime: number; offset: number; signal: AbortSignal;
  pin?: KeyObject; verify?: () => Promise<void>;
  deadline: number; abort(): void; resolve(value: string): void; reject(reason: unknown): void;
};

function connection(socket: Socket, publicPin: PublicPin, valid: () => boolean, release: () => void) {
  let phase: Phase = 'hello', closed = false;
  let frame = Buffer.alloc(hello.length), used = 0;
  let job: Job | undefined;
  let deadline = performance.now() + ackMs;
  let timer = setTimeout(() => drop(), ackMs);
  let pong:ReturnType<typeof setTimeout>|undefined;
  const heartbeat=setInterval(()=>{
    if(phase!=='idle'||closed||pong)return;
    pong=setTimeout(()=>drop(),10_000);
    write(Buffer.of(0x48));
  },45_000);
  heartbeat.unref();

  function expect(next: Phase, size: number) {
    frame.fill(0);
    frame = Buffer.alloc(size);
    used = 0;
    phase = next;
  }
  function finish(text?: string, error: unknown = new Error('recognition_failed')) {
    const current = job;
    clearTimeout(timer);
    job = undefined;
    expect('idle', 0);
    if (!current) return;
    current.signal.removeEventListener('abort', current.abort);
    current.audio = undefined;
    current.verify = undefined;
    if (text === undefined) current.reject(error);
    else current.resolve(text);
  }
  function drop(reason: unknown = new VoiceLinkUnavailable()) {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);clearTimeout(pong);
    socket.destroy();
    release();
    finish(undefined, reason);
  }
  function live() {
    return !closed && !socket.destroyed && socket.writable && !socket.readableEnded && valid();
  }
  function write(bytes: Buffer) {
    try { return socket.write(bytes); }
    catch { drop(); return false; }
  }
  // At most one extra chunk is handed to the stream before backpressure.
  // The input belongs to the caller and is never copied into a frame queue.
  function send() {
    if (phase !== 'sending') return;
    const current = job;
    if (!current?.audio || current.signal.aborted || performance.now() >= deadline || !live()) return drop();
    const audio = current.audio;
    while (current.offset < audio.length) {
      const start = current.offset;
      current.offset = Math.min(audio.length, start + chunkSize);
      const ready = write(audio.subarray(start, current.offset));
      if (!ready || closed) return;
    }
    current.audio = undefined;
    expect('receipt',17);
  }

  function allowed(current: Job) {
    return job === current && !current.signal.aborted && performance.now() < deadline && live();
  }
  // A full write only means that the local socket accepted the bytes. The
  // remote recognizer must wait for a new authorization after its receipt.
  async function authorize(current: Job, confirm: boolean) {
    if (!allowed(current)) return drop();
    expect('checking',0);
    try {
      if (current.verify) await current.verify();
    } catch (error) { return drop(error); }
    if (!allowed(current)) return drop();
    try {
      if (confirm || current.verify) {
        const pin = publicPin();
        if (!(pin instanceof KeyObject) || pin.type !== 'public' || pin.asymmetricKeyType !== 'ed25519' ||
            !current.pin?.equals(pin)) return drop();
      }
    } catch { return drop(); }
    if (!allowed(current)) return drop();
    if (confirm) {
      expect('header',21);
      write(Buffer.concat([Buffer.from([0x47]),current.nonce]));
      return;
    }
    if (!current.audio) return drop();
    const header = Buffer.alloc(22);
    header[0] = 0x56;
    current.nonce.copy(header,1);
    header[17] = current.mime;
    header.writeUInt32BE(current.audio.length,18);
    expect('sending',0);
    if (write(header)) send();
  }

  function read(data: Buffer) {
    let pos = 0;
    // An idle probe and the next user request may share one pipe read.
    if(pong){
      if(data[0]!==0x49)return drop();
      clearTimeout(pong);pong=undefined;pos++;
    }
    while (pos < data.length) {
      if (closed || phase === 'idle' || phase === 'checking' || phase === 'sending' || performance.now() >= deadline) return drop();
      const n = data.copy(frame, used, pos, pos + frame.length - used);
      used += n;
      pos += n;
      if (used < frame.length) return;
      // Only a result header may be immediately followed by another field.
      if ((phase !== 'header' && pos !== data.length) || !live()) return drop();
      if (phase === 'hello') {
        if (!frame.equals(hello)) return drop();
        return finish();
      }
      const current = job;
      if (!current || current.signal.aborted) return drop();
      if (phase === 'text') {
        let text: string;
        try { text = new TextDecoder('utf-8',{fatal:true}).decode(frame); }
        catch { return drop(); }
        if (!text.trim() || text.length > 4000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return drop();
        return finish(text);
      }
      if (!frame.subarray(1,17).equals(current.nonce)) return drop();
      if (phase === 'ack') {
        if (frame[0] !== 0x41 || !current.audio) return drop();
        // Read the current pin only after the full reply. Rotation or
        // revocation applies to the next handoff, even on an existing link.
        try {
          const pin = publicPin();
          if (!(pin instanceof KeyObject) || pin.type !== 'public' || pin.asymmetricKeyType !== 'ed25519' ||
              !verify(null, Buffer.concat([ackLabel,current.nonce]), pin, frame.subarray(17))) return drop();
          current.pin = pin;
        } catch { return drop(); }
        if (!allowed(current)) return drop();
        clearTimeout(timer);
        deadline = current.deadline;
        timer = setTimeout(() => drop(), Math.max(1,deadline - performance.now()));
        void authorize(current,false);
        return;
      }
      if (phase === 'receipt') {
        if (frame[0] !== 0x52) return drop();
        void authorize(current,true);
        return;
      }
      const size = frame.readUInt32BE(17);
      if (frame[0] === 0x45 && !size && pos === data.length) return finish();
      if (frame[0] !== 0x54 || size < 1 || size > maxText) return drop();
      expect('text',size);
    }
  }
  socket.on('data', read);
  socket.on('drain', send);
  for (const event of ['error','close','end']) socket.on(event, () => drop());

  const transcribe: Transcribe = async ({audio,mime,verify}, signal) => {
    if (closed || phase === 'hello' || !live()) throw new VoiceLinkUnavailable();
    if (job) throw new VoiceLinkBusy();
    const type = mime === 'audio/webm' ? 1 : mime === 'audio/mp4' ? 2 : mime === 'audio/ogg' ? 3 : 0;
    if (!type || !Buffer.isBuffer(audio) || !audio.length || audio.length > maxAudio) throw Error('invalid_audio');
    if (signal.aborted) { drop(); signal.throwIfAborted(); }
    const nonce = randomBytes(16);
    const {promise, resolve, reject} = Promise.withResolvers<string>();
    const now = performance.now();
    job = {audio, verify, mime:type, nonce, signal, offset:0, deadline:now+jobMs,
      abort:() => drop(signal.reason), resolve, reject};
    signal.addEventListener('abort',job.abort,{once:true});
    expect('ack',81);
    deadline = now + ackMs;
    timer = setTimeout(() => drop(), ackMs);
    write(Buffer.concat([Buffer.from([0x50]),nonce]));
    return promise;
  };
  return { transcribe, drop, ready:() => phase !== 'hello' && live() };
}

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid;
}
function directory(runtime: string) {
  const st = lstatSync(runtime,{bigint:true});
  if (process.platform !== 'linux' || !process.geteuid?.() || st.uid !== BigInt(process.geteuid()) ||
      !st.isDirectory() || (st.mode & 0o7777n) !== 0o700n || realpathSync(runtime) !== runtime)
    throw new VoiceLinkUnavailable();
  return st;
}

export async function openVoiceLink(runtime: string, publicPin: PublicPin) {
  if (typeof publicPin !== 'function') throw new VoiceLinkUnavailable();
  const path = join(runtime,'voice.sock');
  let root: BigIntStats, bound: BigIntStats | undefined;
  let peer: ReturnType<typeof connection> | undefined;
  let closed = false;
  function valid() {
    try {
      if (closed || !bound || !same(directory(runtime),root)) return false;
      const st = lstatSync(path,{bigint:true});
      return st.isSocket() && same(st,bound) && st.nlink === 1n && (st.mode & 0o7777n) === 0o600n;
    } catch { return false; }
  }
  const server = createServer({highWaterMark:16*1024}, socket => {
    if (peer || !valid()) { socket.destroy(); return; }
    peer = connection(socket,publicPin,valid,() => { peer = undefined; });
  });
  server.maxConnections = 1;
  function close() {
    if (closed) return;
    closed = true;
    peer?.drop();
    server.close();
    try {
      if (bound && same(directory(runtime),root) && same(lstatSync(path,{bigint:true}),bound)) unlinkSync(path);
    } catch { /* Never unlink a replacement or follow a changed directory. */ }
  }
  try {
    root = directory(runtime);
    if (Buffer.byteLength(path) > 107 || lstatSync(path,{throwIfNoEntry:false})) throw new VoiceLinkUnavailable();
    // libuv unlinks the original bind name on close. Publish a different,
    // exclusive name so shutdown can never delete a replacement voice.sock.
    const temporary = join(runtime,'.'+randomBytes(6).toString('base64url'));
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject);
      server.listen({path:temporary,backlog:1},() => { server.off('error',reject); resolve(); });
    });
    server.on('error',close);
    bound = lstatSync(temporary,{bigint:true});
    if (!same(directory(runtime),root) || !bound.isSocket() || bound.uid !== root.uid || bound.nlink !== 1n)
      throw new VoiceLinkUnavailable();
    chmodSync(temporary,0o600);
    linkSync(temporary,path);
    unlinkSync(temporary);
    if (!valid()) throw new VoiceLinkUnavailable();
  } catch {
    close();
    throw new VoiceLinkUnavailable();
  }
  const transcribe: Transcribe = async (input, signal) => {
    if (!peer || !valid()) {
      peer?.drop();
      throw new VoiceLinkUnavailable();
    }
    return peer.transcribe(input,signal);
  };
  return {transcribe,available:() => peer?.ready() ?? false,close};
}
