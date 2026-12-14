import type { Attachment } from '../../packages/contracts/chat.ts';
import { validAlbumRemoval, type AlbumRemovalConfirmation, type AlbumPhoto } from '../../packages/contracts/album.ts';

// One signed-in room per document. Never persist this hint or use it to authenticate.
let member: string | undefined;
let retired = false;
export function bindMember(id: string) {
  if (retired || (member && member !== id)) throw new ApiError(401);
  member = id;
}
export function retireMember() { retired = true; }
export function expectedMember() { return member; }
function memberHeaders(initial?: string): Record<string,string> {
  if (retired) throw new ApiError(401);
  const id = member ?? initial;
  return id ? { 'X-NF-Member': id } : {};
}

export class ApiError extends Error {
  readonly status: number;
  readonly messageError?: 'invalid_reply' | 'invalid_attachment';
  readonly albumConfirmation?: AlbumRemovalConfirmation;
  readonly momentError?: 'perspectives_protected';
  constructor(status: number, messageError?: ApiError['messageError'], albumConfirmation?: AlbumRemovalConfirmation,
    momentError?: ApiError['momentError']) {
    super(`HTTP ${status}`);
    this.status = status;
    this.messageError = messageError;
    this.albumConfirmation = albumConfirmation;
    this.momentError = momentError;
  }
}
// Older embedded browsers lack AbortSignal.any/timeout. Keep cancellation
// active through the response body, including when leaving a room.
async function timed<T>(ms: number, parent: AbortSignal | null | undefined,
  send: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, {once:true});
  const timer = setTimeout(abort, ms);
  try { return await send(controller.signal); }
  finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', abort);
  }
}

export async function request<T>(path: string, init?: RequestInit, loginMember?: string): Promise<T> {
  return timed(15_000, init?.signal, async signal => {
    const login = path === 'session' && init?.method === 'POST';
    const perform = async () => {
      const response = await fetch(`/api/${path}`, {
        ...init, credentials: 'same-origin', signal,
        headers: { ...(login ? {} : memberHeaders(loginMember)),
          ...(typeof init?.body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
      });
      if (path === 'room/messages' && init?.method === 'POST' && response.status === 400 &&
          response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json') {
        const data = await response.json().catch(() => null);
        const reason = data?.error;
        throw new ApiError(400, reason === 'invalid_reply' || reason === 'invalid_attachment' ? reason : undefined);
      }
      if (init?.method === 'DELETE' && response.status === 409 && /^room\/album\/[0-9a-f-]{36}$/.test(path)) {
        const data = await response.json().catch(() => null);
        if (data?.error === 'notes_confirmation_required' && path === 'room/album/'+data.id && validAlbumRemoval(data.confirmation))
          throw new ApiError(409, undefined, data.confirmation);
      }
      if (response.status === 409 && (path === 'room/moments' || path === 'room/moments/with-album')) {
        const data = await response.json().catch(() => null);
        if (data?.error === 'perspectives_protected') throw new ApiError(409, undefined, undefined, data.error);
      }
      if (!response.ok) throw new ApiError(response.status);
      return response.json() as Promise<T>;
    };
    // Serialize Set-Cookie responses across cooperating tabs, including renewal.
    const writesCookie = login || (path === 'session' && init?.method === 'DELETE') ||
      path === 'session/resume' || path === 'session/remember';
    if (writesCookie && typeof globalThis.navigator?.locks?.request === 'function')
      return navigator.locks.request('nf-session-cookie', {signal}, perform);
    return perform();
  });
}

export async function upload(kind: 'image' | 'audio', blob: Blob): Promise<Attachment> {
  const fallback = kind === 'image' ? 'image/jpeg' : 'audio/webm';
  return timed(60_000, undefined, async signal => {
    const response = await fetch(`/api/room/attachments?kind=${kind}`, {
      method: 'POST', credentials: 'same-origin', body: blob, signal,
      headers: { ...memberHeaders(), 'Content-Type': blob.type || fallback },
    });
    if (!response.ok) throw new ApiError(response.status);
    const data = await response.json() as { attachment: Attachment };
    return data.attachment;
  });
}

export function transcribeVoice(seq: number, scope: string, parent: AbortSignal): Promise<unknown> {
  return timed(15_000, parent, async signal => {
    if (!member || !scope) throw new ApiError(401);
    const response = await fetch('/api/room/messages/' + seq + '/transcription', {
      method:'POST', credentials:'same-origin', cache:'no-store', redirect:'error', signal,
      headers:{...memberHeaders(), 'X-NF-Transcription-Scope':scope},
    });
    if (!response.ok) throw new ApiError(response.status);
    return response.json();
  });
}

export function uploadAlbumPhoto(id: string, blob: Blob, parent: AbortSignal): Promise<AlbumPhoto> {
  return timed(60_000, parent, async signal => {
    const response = await fetch(`/api/room/album/${id}`, {
      method: 'PUT', credentials: 'same-origin', body: blob, signal,
      headers: { ...memberHeaders(), 'Content-Type': blob.type || 'image/jpeg' },
    });
    if (!response.ok) throw new ApiError(response.status);
    return ((await response.json()) as {photo: AlbumPhoto}).photo;
  });
}

export function wallpaperPhoto(id: string, parent: AbortSignal): Promise<Blob> {
  return timed(15_000, parent, async signal => {
    const response = await fetch('/api/room/wallpaper/photo/' + id, {
      credentials:'same-origin', cache:'no-store', headers:memberHeaders(), signal,
    });
    if (!response.ok) throw new ApiError(response.status);
    const image = await response.blob();
    if (!['image/png','image/jpeg'].includes(image.type) || !image.size) throw new Error('Invalid wallpaper image');
    return image;
  });
}

const shortVideoId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function shortVideoMedia(id: string, part: 'cover' | 'video', parent: AbortSignal): Promise<Blob> {
  return timed(part === 'cover' ? 15_000 : 45_000, parent, async signal => {
    if (!shortVideoId.test(id)) throw Error('Invalid clip identifier');
    if (!member) throw new ApiError(401);
    const cover = part === 'cover';
    const limit = (cover ? 512 : 12 * 1024) * 1024;
    const mime = cover ? 'image/jpeg' : 'video/mp4';
    const response = await fetch('/api/room/videos/' + id + (cover ? '/cover' : ''), {
      credentials:'same-origin', cache:'no-store', redirect:'error', headers:memberHeaders(), signal,
    });
    const declared = response.headers.get('Content-Length');
    const contentType = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || contentType !== mime ||
        (declared !== null && (Number(declared) < 1 || Number(declared) > limit))) {
      void response.body?.cancel().catch(() => undefined);
      throw new ApiError(response.status);
    }
    const reader = response.body?.getReader();
    if (!reader) throw Error('Missing media response');
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw Error('Media exceeds limit');
        chunks.push(value);
      }
      if (!bytes || (declared !== null && bytes !== Number(declared))) throw Error('Incomplete media response');
      return new Blob(chunks, {type:mime});
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  });
}
