import { parseWishChange } from '../../../packages/contracts/wishes.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

export function createWishesRoutes(store: Store, hub: Hub): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest }) => {
    if (pathname !== '/api/room/wishes' || (method !== 'GET' && method !== 'PUT')) return;
    if (url.search) throw new RequestError(400, 'invalid_wish');
    if (method === 'GET') return json(res, 200, await store.wishes());
    const change = parseWishChange(await jsonBody(req));
    if (!change) throw new RequestError(400, 'invalid_wish');
    const result = await store.changeWish(digest, change);
    if (typeof result === 'string') throw new RequestError(result === 'unauthorized' ? 401 : 409, result);
    hub.broadcast({ type: 'wishes' });
    if (result.createdMemory) hub.broadcast({ type: 'moments' });
    return json(res, 200, { wish: result.wish });
  };
}
