import {
  parseVideoUploadProgress, VIDEO_CHUNK_BYTES, VIDEO_INPUT_BYTES, videoUploadFaults,
  type ReadyVideoUpload, type VideoUploadFault, type VideoUploadProgress, type VideoUploadStart,
} from '../../../packages/contracts/video-upload.ts';

// The adapter is scoped to a verified login. It must check that binding on every operation.
export type VideoUploadTransport = {
  begin(input: VideoUploadStart, signal: AbortSignal): Promise<unknown>;
  status(id: string, signal: AbortSignal): Promise<unknown>;
  append(id: string, offset: number, data: ArrayBuffer, sha256: string, signal: AbortSignal): Promise<unknown>;
  abandon(id: string, signal: AbortSignal): Promise<void>;
};

type Failure = VideoUploadFault | 'invalid_file' | 'wrong_file' | 'crypto_unavailable' |
  'transport' | 'invalid_progress' | 'cancelled' | 'session_changed';
type CancelResult = 'cancelled' | 'unconfirmed' | 'session_changed';

export class VideoUploadError extends Error {
  readonly code: Failure;
  constructor(code: Failure) { super(code); this.code = code; }
}

function failure(error: unknown): VideoUploadError {
  if (error instanceof VideoUploadError) return error;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return new VideoUploadError(videoUploadFaults.find(candidate => candidate === code) ?? 'transport');
}

async function sha256(data: ArrayBuffer) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Create one controller per draft. Only call send after the sender explicitly confirms it.
export function createVideoUpload(transport: VideoUploadTransport, session: AbortSignal,
  onProgress?: (value:VideoUploadProgress) => void,validate?: (bytes:Uint8Array)=>void) {
  let start: VideoUploadStart | undefined;
  let progress: VideoUploadProgress | undefined;
  let id: string | undefined;
  let began = false;
  let terminal: Failure | undefined;
  let active: { file: Blob; controller: AbortController; result: Promise<ReadyVideoUpload> } | undefined;
  let abandonment: Promise<CancelResult> | undefined;

  function check(signal?:AbortSignal) {
    if (session.aborted) throw new VideoUploadError('session_changed');
    if (terminal) throw new VideoUploadError(terminal);
    if (signal?.aborted) throw new VideoUploadError('transport');
  }

  function abandon(knownId: string): Promise<CancelResult> {
    if (session.aborted) return Promise.resolve('session_changed');
    return abandonment ??= (async () => {
      try {
        await transport.abandon(knownId, session);
        return session.aborted ? 'session_changed' : 'cancelled';
      } catch (error) {
        const { code } = failure(error);
        if (session.aborted || code === 'unauthorized') return 'session_changed';
        return 'unconfirmed';
      }
    })();
  }

  function accept(value: unknown, bytes: number, minimum: number, signal:AbortSignal) {
    check(signal);
    const next = parseVideoUploadProgress(value,bytes);
    if (!next || (id && next.id !== id) || next.offset < minimum) throw new VideoUploadError('invalid_progress');
    id = next.id;
    progress = next;
    onProgress?.(next);
    return next;
  }

  async function prepare(file: Blob, signal:AbortSignal) {
    if (!(file instanceof Blob) || file.size < 1 || file.size > VIDEO_INPUT_BYTES) throw new VideoUploadError('invalid_file');
    if (start && file.size !== start.bytes) throw new VideoUploadError('wrong_file');
    if (!globalThis.crypto?.subtle || typeof globalThis.crypto.randomUUID !== 'function') throw new VideoUploadError('crypto_unavailable');
    const data = await file.arrayBuffer();
    try {
      check(signal);
      if (data.byteLength !== file.size) throw new VideoUploadError('invalid_file');
      validate?.(new Uint8Array(data));
      const sha = await sha256(data);
      check(signal);
      if (start && start.sha256 !== sha) throw new VideoUploadError('wrong_file');
      return start ??= Object.freeze({ requestId:globalThis.crypto.randomUUID(), bytes:file.size, sha256:sha });
    } finally { new Uint8Array(data).fill(0); }
  }

  async function read(input: VideoUploadStart, signal: AbortSignal) {
    const { bytes } = input;
    if (id) return accept(await transport.status(id,signal),bytes,progress?.offset ?? 0,signal);
    began = true;
    const value = await transport.begin(input,signal);
    // Some adapters cannot cancel a request already received by the server.
    if (terminal === 'cancelled' && !session.aborted) {
      id = parseVideoUploadProgress(value,bytes)?.id;
      if (id) void abandon(id);
    }
    return accept(value,bytes,0,signal);
  }

  async function append(file: Blob, current: VideoUploadProgress, signal: AbortSignal) {
    const { id: uploadId, offset, bytes } = current;
    const end = Math.min(offset + VIDEO_CHUNK_BYTES, bytes);
    const data = await file.slice(offset,end).arrayBuffer();
    try {
      check(signal);
      if (data.byteLength !== end - offset) throw new VideoUploadError('invalid_file');
      const hash = await sha256(data);
      check(signal);
      try {
        const receipt = await transport.append(uploadId,offset,data,hash,signal);
        return accept(receipt,bytes,end,signal);
      } catch (error) {
        check(signal);
        const fault = failure(error);
        if (fault.code !== 'transport' && fault.code !== 'conflict') throw fault;
        // An error offset is not a receipt. One bounded read may confirm the append.
        const recovered = accept(await transport.status(uploadId,signal),bytes,offset,signal);
        if (recovered.offset < end) throw fault;
        return recovered;
      }
    } finally { new Uint8Array(data).fill(0); }
  }

  async function upload(file: Blob, signal: AbortSignal): Promise<ReadyVideoUpload> {
    try {
      const input = await prepare(file,signal);
      check(signal);
      let current = await read(input,signal);
      while (!current.ready) current = await append(file,current,signal);
      check(signal);
      return { ...current, ready:true };
    } catch (error) {
      check(signal);
      const fault = failure(error);
      if (['unauthorized','not_found','gone','invalid','checksum'].includes(fault.code)) terminal = fault.code;
      throw fault;
    }
  }

  function send(file: Blob, parent?:AbortSignal): Promise<ReadyVideoUpload> {
    try { check(parent); } catch (error) { return Promise.reject(error); }
    if (active) {
      if (active.file !== file) return Promise.reject(new VideoUploadError('busy'));
      if (!active.controller.signal.aborted) return active.result;
      // A file read or digest can outlast interruption. Its cleanup must finish
      // before a retry reuses the upload progress and starts a new operation.
      return active.result.catch(() => undefined).then(() => send(file,parent));
    }
    const controller = new AbortController();
    const stop = () => controller.abort();
    session.addEventListener('abort',stop,{once:true});
    parent?.addEventListener('abort',stop,{once:true});
    const result = upload(file,controller.signal).finally(() => {
      session.removeEventListener('abort',stop);
      parent?.removeEventListener('abort',stop);
      active = undefined;
    });
    active = { file, controller, result };
    return result;
  }

  function stop() {
    terminal = 'cancelled';
    active?.controller.abort();
  }

  async function cancel(): Promise<CancelResult> {
    if (session.aborted || terminal === 'unauthorized') return 'session_changed';
    if (terminal === 'gone') return 'unconfirmed';
    if (terminal === 'not_found') return 'unconfirmed';
    stop();
    if (!began) return 'cancelled';
    return id ? abandon(id) : 'unconfirmed';
  }

  return { send, cancel, stop, didBegin:()=>began, getUploadId:()=>id,
    getProgress: () => session.aborted || terminal ? undefined : progress };
}
