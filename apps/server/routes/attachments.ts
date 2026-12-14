import { MAX_AUDIO_BYTES, MAX_IMAGE_BYTES, prepareAudio, prepareImage, type MediaStore } from '../media.ts';
import type { ServerResponse } from 'node:http';
import type { Store } from '../store.ts';
import { json, readBody, RequestError, uuid, type AuthenticatedRoute } from './shared.ts';

export function pictureDecoder() {
  // Sharp's thread setting alone does not limit parallel decodes. Keep only
  // one in memory at a time on the shared, memory-constrained host.
  let decoding = Promise.resolve();
  let waiting = 0;
  return async (raw: Buffer) => {
    if (waiting >= 3) throw new RequestError(503, 'photo_busy');
    ++waiting;
    const result = decoding.then(() => prepareImage(raw));
    decoding = result.then(() => {}, () => {});
    try { return await result; } finally { --waiting; }
  };
}

export async function serveImageOrAudio(res: ServerResponse, media: MediaStore, file: {storageKey: string; mime: string}): Promise<true> {
  let body: Buffer;
  try { body = await media.read(file.storageKey); }
  catch { throw new RequestError(404, 'not_found'); }
  res.writeHead(200, {
    'Content-Type': file.mime,
    'Content-Length': String(body.length),
    'Cache-Control': 'private, no-store',
    'Content-Disposition': 'inline; filename="attachment"',
  });
  res.end(body);
  return true;
}

export function createAttachmentRoutes(store: Store, media: MediaStore, decodePhoto: ReturnType<typeof pictureDecoder>): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, session }) => {
    if (pathname === '/api/room/attachments' && method === 'POST') {
      const kind = url.searchParams.get('kind');
      if (kind !== 'image' && kind !== 'audio') throw new RequestError(400, 'invalid_kind');
      const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith(kind === 'image' ? 'image/' : 'audio/')) throw new RequestError(415, 'unsupported_media_type');
      const limit = kind === 'image' ? MAX_IMAGE_BYTES : MAX_AUDIO_BYTES;
      if (!await media.hasSpace()) throw new RequestError(507, 'media_full');
      const raw = await readBody(req, limit);
      const prepared = kind === 'image' ? await decodePhoto(raw) : await prepareAudio(raw);
      if (typeof prepared === 'string') {
        throw new RequestError(prepared === 'too_large' ? 413 : prepared === 'unsupported' ? 415 : 400, prepared);
      }
      const storageKey = await media.save(prepared.data, prepared.ext);
      try {
        const attachment = await store.createAttachment({
          uploaderId: session.id, kind: prepared.kind, mime: prepared.mime, bytes: prepared.bytes,
          width: prepared.width, height: prepared.height, storageKey,
        });
        return json(res, 201, { attachment: { ...attachment, storageKey: undefined } });
      } catch (error) {
        await media.remove(storageKey);
        throw error;
      }
    }
    const attachmentMatch = /^\/api\/room\/attachments\/([0-9a-f-]{36})$/.exec(pathname);
    if (attachmentMatch && method === 'GET') {
      const id = uuid(attachmentMatch[1]);
      const attachment = id ? await store.attachment(id, session.id) : null;
      if (!attachment) throw new RequestError(404, 'not_found');
      return serveImageOrAudio(res, media, attachment);
    }
  };
}
