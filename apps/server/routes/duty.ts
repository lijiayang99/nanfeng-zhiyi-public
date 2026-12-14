import { MAX_DUTY_NOTE } from '../../../packages/contracts/duty.ts';
import type { DutyTimers } from '../duty.ts';
import type { Hub } from '../realtime.ts';
import type { Store } from '../store.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

export function createDutyRoutes(store: Store, hub: Hub, timers: DutyTimers, graceMs: number): AuthenticatedRoute {
  return async ({ req, res, pathname, method, digest, session }) => {
    if (pathname === '/api/me/lamp' && method === 'PUT') {
      const {nickname,learning,revision} = await jsonBody(req);
      if (typeof nickname !== 'string' || nickname.length>20 || !nickname.isWellFormed() ||
          /[\x00-\x1f]/.test(nickname) || typeof learning!=='boolean') throw new RequestError(400,'invalid_profile');
      // A pre-revision tab cannot safely confirm the current learning preference.
      if (revision === undefined) throw new RequestError(409,'profile_changed');
      if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || revision > 2147483647)
        throw new RequestError(400,'invalid_profile');
      const state = await store.profile(digest,{nickname:nickname.trim(),learning,revision});
      if (!state) throw new RequestError(401,'unauthorized');
      if (state === 'conflict') throw new RequestError(409,'profile_changed');
      timers.cancelStale([{id:session.id,dutyVersion:state.profile.revision}]);
      hub.broadcast({ type:'duty' });
      return json(res,200,{...state,cloud:store.cloud});
    }
    if (pathname === '/api/room/duty' && method === 'GET') {
      return json(res, 200, { ...await store.duty(session.id), cloud: store.cloud });
    }
    if (pathname === '/api/room/duty/pause' && method === 'PUT') {
      const input = await jsonBody(req);
      const { paused, pauseRevision } = input;
      if (Object.keys(input).length !== 2 || typeof paused !== 'boolean' || typeof pauseRevision !== 'number' ||
          !Number.isSafeInteger(pauseRevision) || pauseRevision < 0 || pauseRevision >= 2147483647)
        throw new RequestError(400, 'invalid_pause');
      const result = await store.pauseDuty(digest, paused, pauseRevision);
      if (result === 'unauthorized') throw new RequestError(401, result);
      if (result === 'conflict') throw new RequestError(409, 'pause_changed');
      timers.roomChanged(paused, graceMs);
      hub.broadcast({ type: 'duty' });
      return json(res, 200, { ...result, cloud: store.cloud });
    }
    if (pathname === '/api/me/duty' && method === 'PUT') {
      const input = await jsonBody(req);
      const { mode, note, pauseRevision } = input;
      if (pauseRevision !== undefined && (typeof pauseRevision !== 'number' || !Number.isSafeInteger(pauseRevision) ||
          pauseRevision < 0 || pauseRevision > 2147483647)) throw new RequestError(400, 'invalid_duty');
      if (Object.keys(input).some(key => key !== 'mode' && key !== 'note' && key !== 'pauseRevision')) throw new RequestError(400, 'invalid_duty');
      if (note !== undefined && (mode === 'off' || typeof note !== 'string' || note.length > MAX_DUTY_NOTE ||
          !note.isWellFormed() || note.includes('\0'))) throw new RequestError(400, 'invalid_note');
      if (mode !== 'off' && mode !== 'hour' && mode !== 'always') throw new RequestError(400, 'invalid_duty');
      const result = await store.changeDuty(digest, { mode, note: note?.trim(), pauseRevision });
      if ('error' in result) throw new RequestError(result.error === 'duty_paused' ? 409 : 401, result.error);
      timers.reset(session.id, result.me.expiresAtMs);
      hub.broadcast({ type: 'duty' });
      return json(res, 200, { ...result, cloud: store.cloud });
    }
  };
}
