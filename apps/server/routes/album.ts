import { validSetChange } from '../../../packages/contracts/photoSets.ts';
import { createHash } from 'node:crypto';
import { MAX_MOMENT_SOURCES, parseAlbumNote, validAlbumRemoval, type AlbumCursor, type AlbumOrderChange } from '../../../packages/contracts/album.ts';
import { MAX_IMAGE_BYTES, type MediaStore } from '../media.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { serveImageOrAudio, type pictureDecoder } from './attachments.ts';
import { json, jsonBody, readBody, RequestError, uuid, type AuthenticatedRoute } from './shared.ts';

function albumCursor(query: URLSearchParams): AlbumCursor | undefined {
  const at = query.getAll('before_at');
  const ids = query.getAll('before_id');
  if (!at.length && !ids.length) return undefined;
  const id = ids.length === 1 && uuid(ids[0]);
  if (!id || at.length !== 1 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at[0])) {
    throw new RequestError(400, 'invalid_cursor');
  }
  const date = new Date(at[0]);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== at[0]) throw new RequestError(400, 'invalid_cursor');
  return { createdAt: at[0], id };
}

export function createAlbumRoutes(
  store: Store, media: MediaStore, hub: Hub, decodePhoto: ReturnType<typeof pictureDecoder>,
): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest, session }) => {
    if(pathname==='/api/room/photo-sets' && (method==='GET'||method==='PUT')){
      if(url.search)throw new RequestError(400,'invalid_photo_set');
      if(method==='GET'){
        const state=await store.photoSets(digest);
        if(state==='unauthorized')throw new RequestError(401,state);
        return json(res,200,state);
      }
      const change=await jsonBody(req);
      if(!validSetChange(change))throw new RequestError(400,'invalid_photo_set');
      const result=await store.changePhotoSets(digest,change);
      if(typeof result==='string')throw new RequestError(({invalid:400,unauthorized:401,conflict:409})[result],result);
      if(result.changed)hub.broadcast({type:'photoSets'});
      return json(res,200,result.state);
    }
    if (pathname === '/api/room/album' && method === 'GET') {
      const uploaders = url.searchParams.getAll('uploader_id');
      const uploader = uploaders[0];
      if (uploaders.length > 1 || (uploader !== undefined && uploader !== 'a' && uploader !== 'b')) {
        throw new RequestError(400, 'invalid_uploader');
      }
      const before = albumCursor(url.searchParams);
      const order = url.searchParams.getAll('order');
      const versions = url.searchParams.getAll('order_version');
      if (!order.length && !versions.length) return json(res, 200, await store.albumPage(before, uploader));
      const version = uuid(versions[0]);
      if (order.length !== 1 || order[0] !== 'shared' || versions.length > 1 || ((before || versions.length) && !version))
        throw new RequestError(400, 'invalid_album_order');
      const page = await store.sharedAlbumPage(before, uploader, version ?? undefined);
      if (page === 'conflict') throw new RequestError(409, 'album_order_conflict');
      return json(res, 200, page);
    }
    if (pathname === '/api/room/album/order' && method === 'PUT') {
      const body = await jsonBody(req);
      const orderVersion = uuid(body.orderVersion);
      const id = uuid(body.id), targetId = uuid(body.targetId);
      const count = Object.keys(body).length;
      let change: AlbumOrderChange;
      if (orderVersion && count === 2 && body.reset === true) change = { orderVersion, reset:true };
      else if (orderVersion && count === 3 && id && targetId && id !== targetId) change = { orderVersion, id, targetId };
      else throw new RequestError(400, 'invalid_album_order');
      const result = await store.changeAlbumOrder(digest, change);
      if (result === 'unauthorized') throw new RequestError(401, result);
      if (result === 'conflict') throw new RequestError(409, 'album_order_conflict');
      if (result.changed) hub.broadcast({type:'album',orderVersion:result.state.orderVersion});
      return json(res, 200, result.state);
    }
    // Read-only batch lookup. Keep the selected identifiers out of URLs and access logs.
    if (pathname === '/api/room/album/active' && method === 'POST') {
      const body = await jsonBody(req);
      if (Object.keys(body).length !== 1 || !Array.isArray(body.ids) ||
          !body.ids.length || body.ids.length > MAX_MOMENT_SOURCES) throw new RequestError(400, 'invalid_photo_ids');
      const ids = body.ids.map(uuid).filter((id): id is string => !!id);
      if (new Set(ids).size !== body.ids.length) throw new RequestError(400, 'invalid_photo_ids');
      return json(res, 200, { ids: await store.activeAlbumIds(ids) });
    }
    const back = /^\/api\/room\/album\/([0-9a-f-]{36})\/back$/.exec(pathname);
    const photoId = back && uuid(back[1]);
    if (photoId && method === 'GET') {
      const value = await store.albumBack(photoId);
      if (!value) throw new RequestError(404, 'not_found');
      return json(res, 200, value);
    }
    if (photoId && method === 'PUT') {
      const note = parseAlbumNote(await jsonBody(req));
      if (!note) throw new RequestError(400, 'invalid_note');
      const result = await store.changeAlbumNote(digest, photoId, note);
      if (typeof result === 'string') {
        const status = {unauthorized:401, invalid_note:400, not_found:404, conflict:409};
        throw new RequestError(status[result], result);
      }
      if (result.changed) hub.broadcast({type:'album',notes:true});
      return json(res, 200, result.back);
    }
    const match = /^\/api\/room\/album\/([0-9a-f-]{36})(\/with-notes)?$/.exec(pathname);
    if (match?.[2] && method !== 'DELETE') return;
    const id = match && uuid(match[1]);
    if (!id) return;
    if (method === 'GET') {
      const image = await store.albumImage(id);
      if (!image) throw new RequestError(404, 'not_found');
      return serveImageOrAudio(res, media, image);
    }
    if (method === 'PUT') {
      const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (!contentType.startsWith('image/')) throw new RequestError(415, 'unsupported_media_type');
      const raw = await readBody(req, MAX_IMAGE_BYTES);
      const hash = createHash('sha256').update(raw).digest('hex');
      const replay = await store.replayAlbumUpload(id, session.id, hash);
      if (replay?.kind === 'conflict') throw new RequestError(409, 'photo_conflict');
      if (replay?.kind === 'existing') return json(res, 200, { photo: replay.photo });
      if (!await media.hasSpace()) throw new RequestError(507, 'media_full');
      const image = await decodePhoto(raw);
      if (typeof image === 'string') throw new RequestError(image === 'too_large' ? 413 : image === 'unsupported' ? 415 : 400, image);
      if (!image.width || !image.height) throw new RequestError(400, 'invalid_image');
      const storageKey = await media.save(image.data, image.ext);
      let adopted = false;
      try {
        const result = await store.createAlbumPhoto(digest, {
          id, digest: hash, width: image.width, height: image.height, bytes: image.bytes, mime: image.mime, storageKey,
        });
        if (result.kind === 'unauthorized') throw new RequestError(401, 'unauthorized');
        if (result.kind === 'conflict') throw new RequestError(409, 'photo_conflict');
        adopted = result.kind === 'inserted';
        if (adopted) hub.broadcast({type:'album'});
        return json(res, adopted ? 201 : 200, { photo: result.photo });
      } finally {
        if (!adopted) await media.remove(storageKey);
      }
    }
    if (method === 'DELETE') {
      let confirmation;
      if (match?.[2]) {
        if (!req.headers['content-type']) throw new RequestError(400, 'invalid_confirmation');
        const input = await jsonBody(req);
        if (!validAlbumRemoval(input)) throw new RequestError(400, 'invalid_confirmation');
        confirmation = input;
      }
      const result = await store.removeAlbumPhoto(digest, id, confirmation);
      if (typeof result === 'object')
        return json(res,409,{error:'notes_confirmation_required', id, confirmation:result.confirmation});
      if (result === 'notes_changed') throw new RequestError(409, result);
      if (result === 'unauthorized') throw new RequestError(401, result);
      if (result === 'not_found') throw new RequestError(404, result);
      if (result === 'removed') hub.broadcast({type:'album'});
      return json(res, 200, { id });
    }
  };
}
