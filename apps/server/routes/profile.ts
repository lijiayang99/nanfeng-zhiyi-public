import sharp from 'sharp';
import { validLook } from '../../../packages/contracts/chat.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { json, jsonBody, readBody, uuid, RequestError, type AuthenticatedRoute } from './shared.ts';

const maxPortraitInput = 768 * 1024;
const maxPortraitOutput = 96 * 1024;
const maxPortraitEdge = 1024;

function portraitFormat(raw: Buffer, mime: string) {
  if (mime === 'image/jpeg' && raw.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpeg';
  if (mime === 'image/png' && raw.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (mime === 'image/webp' && raw.toString('ascii', 0, 4) === 'RIFF' && raw.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  throw new RequestError(415, 'unsupported_portrait');
}

async function preparePortrait(raw: Buffer, mime: string) {
  const format = portraitFormat(raw, mime);
  try {
    const image = sharp(raw, { limitInputPixels: maxPortraitEdge ** 2, failOn: 'error' });
    const metadata = await image.metadata();
    if (metadata.format !== format || !metadata.width || metadata.width !== metadata.height ||
        metadata.width > maxPortraitEdge || (metadata.pages ?? 1) !== 1) {
      throw new RequestError(400, 'invalid_portrait');
    }
    const encoded = await image.autoOrient().resize(256, 256, { withoutEnlargement: true })
      .webp({ quality: 78, alphaQuality: 82, effort: 3 }).toBuffer();
    if (encoded.length > maxPortraitOutput) throw new RequestError(413, 'portrait_too_large');
    return encoded.toString('base64');
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, 'invalid_portrait');
  }
}

export function createProfileRoutes(store: Store,hub:Hub): AuthenticatedRoute {
  const pushTests = new Map<string, number>();
  let portraitUploads = 0;
  let encoding = Promise.resolve();

  return async ({ req, res, url, pathname, method, digest, session }) => {
    const portraitPath = /^\/api\/me\/portraits(?:\/([ab]))?$/.exec(pathname);
    if (portraitPath) {
      const role = portraitPath[1];
      const owner = url.searchParams.get('owner');
      if (owner !== null && owner !== session.id) throw new RequestError(403, 'wrong_portrait_owner');
      if (!role && method === 'GET') {
        const photos = await store.portraits(digest);
        if (!photos) throw new RequestError(401, 'unauthorized');
        return json(res, 200, { photos });
      }
      if (role !== 'a' && role !== 'b') return;
      if (method !== 'PUT' && method !== 'DELETE') return;
      let photo: string | null = null;
      if (method === 'PUT') {
        const mime = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
          req.resume();
          throw new RequestError(415, 'unsupported_portrait');
        }
        if (portraitUploads >= 3) {
          req.resume();
          throw new RequestError(503, 'photo_busy');
        }
        ++portraitUploads;
        try {
          const raw = await readBody(req, maxPortraitInput);
          const result = encoding.then(() => preparePortrait(raw, mime));
          encoding = result.then(() => {}, () => {});
          photo = await result;
        } finally { --portraitUploads; }
      }
      if (!await store.savePortrait(digest, role, photo)) throw new RequestError(401, 'unauthorized');
      hub.sendTo(session.id, { type: 'appearance' });
      return json(res, 200, { photo });
    }
    if (pathname === '/api/me/look' && method === 'PUT') {
      const look = await jsonBody(req);
      if (!validLook(look)) throw new RequestError(400, 'invalid_look');
      if (!await store.saveLook(digest,look)) throw new RequestError(401,'unauthorized');
      hub.sendTo(session.id,{type:'appearance'});
      return json(res,200,{ok:true});
    }
    if (pathname === '/api/me/push/test' && method === 'POST') {
      const now = Date.now();
      for (const [id,until] of pushTests) if (now>=until) pushTests.delete(id);
      if (pushTests.has(digest) || pushTests.size>=8) throw new RequestError(429,'slow_down');
      pushTests.set(digest,now+15000);
      return json(res,200,{result:await store.push.testDevice(digest)});
    }
    if (pathname === '/api/me/push') {
      if (method === 'GET') return json(res,200,await store.push.status(digest));
      if (method === 'DELETE') {
        // v0.6.13 and older send a bodyless DELETE.
        const legacy = !req.headers['content-type'] && !req.headers['transfer-encoding'] &&
          Number(req.headers['content-length'] ?? 0) === 0;
        const expected = legacy ? undefined : uuid((await jsonBody(req)).revision);
        if (expected === null) throw new RequestError(400,'invalid_revision');
        if (!await store.push.unsubscribe(digest,expected)) throw new RequestError(409,'subscription_changed');
        return json(res,200,{ok:true});
      }
      if (method === 'PUT') {
        const {endpoint,revision} = await jsonBody(req);
        const expected = revision === undefined || revision === null ? revision : uuid(revision);
        if (expected === null && revision !== null) throw new RequestError(400,'invalid_revision');
        const result = await store.push.subscribe(digest,endpoint,expected);
        if (result === 'conflict') throw new RequestError(409,'subscription_changed');
        if (!result) throw new RequestError(400,'invalid_endpoint');
        return json(res,200,{ok:true});
      }
    }
  };
}
