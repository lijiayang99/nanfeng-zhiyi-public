import { parseTodayChange } from '../../../packages/contracts/today.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

export function createTodayRoutes(store: Store, hub: Hub): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest }) => {
    if (pathname !== '/api/room/today' || (method !== 'GET' && method !== 'PUT')) return;
    if (url.search) throw new RequestError(400, 'invalid_today');
    const change = method === 'PUT' ? parseTodayChange(await jsonBody(req)) : undefined;
    if (change === null) throw new RequestError(400, 'invalid_today');
    const result = await store.today(digest, change);
    if (typeof result === 'string') throw new RequestError(result === 'unauthorized' ? 401 : 409, result);
    if (result.changed) hub.broadcast({ type: 'today' });
    return json(res, 200, result.view);
  };
}
