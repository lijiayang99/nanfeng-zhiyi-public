import { VoiceLinkBusy, VoiceLinkUnavailable } from './voice-link.ts';
import { voiceFormat } from './audioTracks.ts';
import { MAX_AUDIO_BYTES, type MediaStore } from './media.ts';
import { RequestError } from './routes/shared.ts';
import type { Store } from './store.ts';

// The adapter must bound decoded audio duration and honour the signal.
// Never pass cookies, message metadata, storage paths or conversation context.
export type Transcribe = ((input: { audio: Buffer; mime: string; verify?:()=>Promise<void> }, signal: AbortSignal) => Promise<string>)
  & {available?: () => boolean};

type Job = {
  digest: string;
  seq: number;
  controller: AbortController;
  result: Promise<string>;
  waiting: number;
};

const busy = () => new RequestError(429, 'transcription_busy');
const missing = () => new RequestError(404, 'voice_not_found');
const unauthorized = () => new RequestError(401, 'unauthorized');
const disabled = () => new RequestError(503, 'transcription_disabled');
const failed = () => new RequestError(502, 'transcription_failed');

export function createTranscriptions(store: Pick<Store, 'transcriptionSource'>, media: Pick<MediaStore, 'readVoice'>,
  transcribe?: Transcribe, timeoutMs = 12_000) {
  const active = new Map<string, Job>();
  const starts = new Map<string, number[]>();
  let closed = false;

  function charge(member: string) {
    const now = Date.now();
    const recent = (starts.get(member) ?? []).filter(t => now - t < 60_000);
    if (recent.length >= 5) throw busy();
    starts.set(member, [...recent, now]);
  }

  async function recognize(member: string, digest: string, seq: number, signal: AbortSignal,
    adapter: Transcribe, expiresAt: number, deadline: number) {
    function check() {
      signal.throwIfAborted();
      if (Date.now() >= expiresAt) throw unauthorized();
      if (performance.now() >= deadline) throw new RequestError(504, 'transcription_timeout');
    }
    async function source() {
      const row = await store.transcriptionSource(digest, member, seq);
      signal.throwIfAborted();
      if (row === 'unauthorized') throw unauthorized();
      if (!row) throw missing();
      return row;
    }
    const voice = await source();
    async function recheck() {
      const current = await source();
      if (voice.id !== current.id || voice.storageKey !== current.storageKey ||
          voice.mime !== current.mime || voice.bytes !== current.bytes) throw missing();
    }
    if (!Number.isSafeInteger(voice.bytes) || voice.bytes < 1 || voice.bytes > MAX_AUDIO_BYTES) throw new RequestError(415, 'unsupported_audio');
    check();
    charge(member);
    let text: string;
    const audio = await media.readVoice(voice.storageKey, voice.bytes).catch(() => { throw missing(); });
    const wipe = () => { audio.fill(0); };
    signal.addEventListener('abort', wipe, { once: true });
    try {
      signal.throwIfAborted();
      if (audio.length !== voice.bytes || voiceFormat(audio)?.mime !== voice.mime) {
        throw new RequestError(415, 'unsupported_audio');
      }
      await recheck();
      check();
      try {
        const verify=async()=>{check();await recheck();check();};
        text = await adapter({ audio, mime: voice.mime, ...(adapter.available?{verify}:{}) }, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof VoiceLinkUnavailable) throw disabled();
        if (error instanceof VoiceLinkBusy) throw busy();
        throw failed();
      }
    } finally {
      signal.removeEventListener('abort', wipe);
      wipe();
    }
    signal.throwIfAborted();
    if (typeof text !== 'string' || text.length > 4000 || !text.isWellFormed() ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || !text.trim()) throw failed();
    await recheck();
    check();
    return text.trim();
  }

  function start(member: string, digest: string, expiresAt: Date, seq: number, adapter: Transcribe): Job {
    const controller = new AbortController();
    const { signal } = controller;
    const remaining = expiresAt.getTime() - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) throw unauthorized();
    const timer = setTimeout(() => controller.abort(remaining <= timeoutMs
      ? unauthorized() : new RequestError(504, 'transcription_timeout')), Math.min(remaining, timeoutMs));
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    // Return promptly on cancellation. Keep the account slot until the adapter
    // actually stops, even if a faulty adapter ignores its cancellation signal.
    const work = recognize(member, digest, seq, signal, adapter, expiresAt.getTime(), performance.now() + timeoutMs)
      .finally(() => active.delete(member));
    const result = Promise.race([work, cancelled]).finally(() => clearTimeout(timer));
    const job = { controller, digest, seq, result, waiting: 0 };
    active.set(member, job);
    return job;
  }

  return {
    enabled: typeof transcribe === 'function',
    async run(member: string, digest: string, expiresAt: Date, seq: number, client: AbortSignal) {
      if (closed || typeof transcribe !== 'function') throw disabled();
      client.throwIfAborted();
      if (transcribe.available && !transcribe.available()) throw disabled();
      if (active.size && !active.has(member)) throw busy();
      const job = active.get(member) ?? start(member, digest, expiresAt, seq, transcribe);
      if (job.digest !== digest || job.seq !== seq || job.waiting >= 4 || job.controller.signal.aborted) throw busy();
      ++job.waiting;
      const left = Promise.withResolvers<never>();
      function leave() {
        left.reject(client.reason);
        if (--job.waiting === 0) job.controller.abort(failed());
      }
      client.addEventListener('abort', leave, { once: true });
      try { return await Promise.race([job.result, left.promise]); }
      finally { client.removeEventListener('abort', leave); }
    },
    recall(seq: number) {
      for (const job of active.values()) if (job.seq === seq) job.controller.abort(missing());
    },
    revoke(digests: ReadonlySet<string>) {
      for (const job of active.values()) if (digests.has(job.digest)) job.controller.abort(unauthorized());
    },
    close() {
      closed = true;
      for (const job of active.values()) job.controller.abort(disabled());
    },
  };
}
