import { parseWallpaperChange, wallpaperId } from '../../../packages/contracts/wallpaper.ts';
import type { MediaStore } from '../media.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { serveImageOrAudio } from './attachments.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

const root = '/api/room/wallpaper';

export function createWallpaperRoutes(store: Store, hub: Hub, media: MediaStore): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest, session }) => {
    if (pathname === root && (method === 'GET' || method === 'PUT')) {
      if (url.search) throw new RequestError(400,'invalid_wallpaper');
      const change = method === 'PUT' ? parseWallpaperChange(await jsonBody(req)) : undefined;
      if (change === null) throw new RequestError(400,'invalid_wallpaper');
      const result = await store.wallpapers(digest,change);
      if (typeof result === 'string') throw new RequestError(result==='unauthorized'?401:result==='invalid_wallpaper'?400:409,result);
      if (result.changed && change) {
        if (change.scope === 'shared') hub.broadcast({ type:'wallpaper' });
        else hub.sendTo(session.id,{ type:'wallpaper' });
      }
      return json(res,200,result.view);
    }
    if (!pathname.startsWith(root+'/photo/') || method !== 'GET') return;
    const id = pathname.slice((root+'/photo/').length);
    if (url.search || !wallpaperId(id)) throw new RequestError(400,'invalid_wallpaper');
    const photo = await store.activeWallpaperPhoto(id);
    if (!photo) throw new RequestError(404,'not_found');
    return serveImageOrAudio(res,media,photo);
  };
}
