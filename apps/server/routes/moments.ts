import { validDate } from '../../../packages/contracts/anniversary.ts';
import { parseMoment, validMomentVersion } from '../../../packages/contracts/moments.ts';
import { perspectiveAction } from '../../../packages/contracts/perspectives.ts';
import type { DutyTimers } from '../duty.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

export function createMomentsRoutes(store: Store, hub: Hub, timers: DutyTimers): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest }) => {
    const perspectives = /^\/api\/room\/moments\/([^/]+)\/perspectives$/.exec(pathname);
    if (perspectives && (method === 'GET' || method === 'PUT')) {
      const id = perspectives[1];
      if (url.search || !validMomentVersion(id, 1)) throw new RequestError(400, 'invalid_perspective');
      const change = method === 'PUT' ? perspectiveAction(await jsonBody(req)) : undefined;
      if (method === 'PUT' && !change) throw new RequestError(400, 'invalid_perspective');
      const result = change ? await store.changePerspective(digest, id, change) : await store.perspectives(digest, id);
      if (typeof result === 'string') throw new RequestError(result === 'unauthorized' ? 401 : result === 'missing' ? 404 : 409, result);
      if (change) hub.broadcast({ type: 'perspectives' });
      return json(res, 200, result);
    }
    const day = /^\/api\/room\/moments\/([^/]+)\/day$/.exec(pathname);
    if (day && method === 'GET') {
      const versions = url.searchParams.getAll('revision');
      const revision = Number(versions[0]);
      if (versions.length !== 1 || !/^[1-9]\d{0,9}$/.test(versions[0]) || !validMomentVersion(day[1], revision))
        throw new RequestError(400,'invalid_moment');
      const links = await store.memoryDay(day[1], revision);
      if (!links) throw new RequestError(404,'memory_not_found');
      return json(res,200,links);
    }
    const creating = pathname === '/api/room/moments/create' && method === 'PUT';
    if (creating || pathname === '/api/room/moments' || (pathname === '/api/room/moments/with-album' && method === 'PUT')) {
      if (method === 'GET') return json(res,200,await store.moments());
      if (method === 'PUT' || method === 'DELETE') {
        const value = await jsonBody(req);
        const input = method === 'PUT' ? parseMoment(value) : validMomentVersion(value.id,value.revision)
          ? { remove:true as const, id:value.id as string, revision:value.revision as number } : null;
        if (!input || (creating && (input.id !== undefined || !validMomentVersion(value.creationId,1))))
          throw new RequestError(400,'invalid_moment');
        const items = await store.changeMoment(digest,input,versions => timers.cancelStale(versions),
          creating ? value.creationId as string : undefined);
        if (typeof items === 'string') throw new RequestError(items==='unauthorized'?401:409,items);
        hub.broadcast({ type:'moments' });
        return json(res,200,items);
      }
    }
    if (pathname === '/api/room/anniversary' && method === 'GET') {
      return json(res, 200, await store.anniversary());
    }
    if (pathname === '/api/room/anniversary' && method === 'PUT') {
      const input = await jsonBody(req);
      const { date, revision } = input;
      if (Object.keys(input).length !== 2 || (date !== null && !validDate(date)) ||
          typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision >= 2147483647) {
        throw new RequestError(400, 'invalid_anniversary');
      }
      const value = await store.changeAnniversary(digest, {date, revision});
      if (value === 'unauthorized') throw new RequestError(401, value);
      if (value === 'conflict') throw new RequestError(409, value);
      hub.broadcast({ type: 'anniversary', value });
      return json(res, 200, value);
    }
  };
}
