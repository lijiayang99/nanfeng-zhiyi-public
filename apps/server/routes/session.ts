import { transcriptionScope } from './transcription.ts';
import {videoUploadScope} from '../video/upload-route.ts';
import { textScope, textSession } from './textOutbox.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Hub } from '../realtime.ts';
import { tokenDigest, type Store } from '../store.ts';
import { json, jsonBody, RequestError, type AuthenticatedRoute } from './shared.ts';

const cookieName = '__Host-nanfeng_session';

export function tokenOf(req: IncomingMessage) {
  const token = req.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
function cookie(value: string, age: number | null) {
  return `${cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict${age === null ? '' : '; Max-Age=' + age}`;
}

export function createSessionRoutes(store: Store, hub: Hub, cloud: boolean, disconnect: (digests: string[]) => void,
  video = false, transcription = false) {
  const voice = (token: string, id: string) => transcription ? { transcriptionScope: transcriptionScope(token, id) } : {};
  const capabilities = (token: string, id: string) => ({
    ...(video && (id === 'a' || id === 'b') ? { videoScope: videoUploadScope(token, id) } : {}),
    ...voice(token, id),
  });
  let attempts = 0;
  let windowEnds = 0;
  let changes = 0;
  let changeWindow = 0;
  // Bound concurrent Argon2 allocations on the shared host.
  let hashing = 0;
  async function limited<T>(fn: () => Promise<T>) {
    if (hashing >= 2) throw new RequestError(429, 'busy');
    ++hashing;
    try { return await fn(); } finally { --hashing; }
  }

  async function loginRequest(req: IncomingMessage, res: ServerResponse) {
    if (Date.now() >= windowEnds) {
      attempts = 0;
      windowEnds = Date.now() + 60_000;
    }
    if (++attempts > 12) throw new RequestError(429, 'too_many_attempts');
    const { login, password, remember = true } = await jsonBody(req);
    if (typeof remember !== 'boolean') throw new RequestError(400, 'invalid_remember');
    if (typeof login !== 'string' || login.length > 64 || typeof password !== 'string' || password.length > 256) {
      throw new RequestError(400, 'invalid_credentials');
    }
    const session = cloud
      ? await limited(() => store.sharedLogin(login, password, remember))
      : await store.signIn(login.trim(), password, remember);
    if (!session) throw new RequestError(401, 'invalid_credentials');
    const previous = tokenOf(req);
    if (previous) {
      const oldDigest = tokenDigest(previous);
      await store.signOut(oldDigest);
      disconnect([oldDigest]);
    }
    res.setHeader('Set-Cookie', cookie(session.token, session.maxAge));
    return json(res, 200, { ok: true, memberId: session.memberId, ...voice(session.token, session.memberId) });
  }

  const authenticated: AuthenticatedRoute = async ({ req, res, pathname, method, token, digest, session }) => {
    if (pathname === '/api/session/login-settings' && cloud) {
      if (session.remembered !== true) throw new RequestError(403, 'trusted_device_required');
      if (method === 'GET') return json(res, 200, await store.loginSettings());
      if (method === 'PUT') {
        if (Date.now() >= changeWindow) {
          changes = 0;
          changeWindow = Date.now() + 60_000;
        }
        if (++changes > 8) throw new RequestError(429, 'too_many_attempts');
        const { a, b, password, current, revision } = await jsonBody(req);
        if (typeof a !== 'string' || typeof b !== 'string' || !/^[a-zA-Z]{1,12}$/.test(a) ||
            !/^[a-zA-Z]{1,12}$/.test(b) || typeof password !== 'string' || typeof current !== 'string' ||
            current.length > 128 || typeof revision !== 'number' || !Number.isSafeInteger(revision)) {
          throw new RequestError(400, 'invalid_settings');
        }
        const result = await limited(() => store.setLogin(digest, {
          a: a.toUpperCase(), b: b.toUpperCase(), current, password, revision,
        }));
        if (result !== 'ok') throw new RequestError(result === 'conflict' ? 409 : result === 'invalid' ? 400 : 403, result);
        return json(res, 200, { a: a.toUpperCase(), b: b.toUpperCase(), revision: revision + 1 });
      }
    }

    if (pathname === '/api/session/text-outbox' && method === 'POST') {
      const {textScope:scope} = await jsonBody(req);
      // Recheck after reading a possibly delayed request body.
      const current = await store.session(digest);
      if (!current) throw new RequestError(401,'unauthorized');
      return json(res,200,textSession(token,current,scope));
    }
    const resume = pathname === '/api/session/resume' && method === 'POST';
    const trust = pathname === '/api/session/remember' && method === 'PUT';
    if (resume || trust) {
      if (trust && session.remembered === false) throw new RequestError(409, 'temporary_session');
      if (session.remembered || trust) {
        const renewed = await store.renewSession(digest, trust);
        if (!renewed) throw new RequestError(401, 'unauthorized');
        hub.renewSession(digest, renewed.expiresAt.getTime());
        res.setHeader('Set-Cookie', cookie(token, renewed.maxAge));
      }
      if (trust) return json(res, 200, { remembered: true });
      return json(res, 200, { ...await store.room(session.id), peerOnline: hub.presenceFor(session.id), textScope:textScope(token,session),...capabilities(token,session.id) });
    }
    if (pathname === '/api/session' && method === 'GET') {
      return json(res, 200, { remembered: session.remembered });
    }
    if (pathname === '/api/session/others' && method === 'DELETE') {
      const revoked = await store.revokeOthers(digest);
      if (!revoked) throw new RequestError(401, 'unauthorized');
      disconnect(revoked);
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/session' && method === 'DELETE') {
      await store.signOut(digest);
      disconnect([digest]);
      res.setHeader('Set-Cookie', cookie('', 0));
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/room' && method === 'GET') {
      return json(res, 200, { ...await store.room(session.id), peerOnline: hub.presenceFor(session.id), textScope:textScope(token,session),...capabilities(token,session.id) });
    }
  };

  return { loginRequest, authenticated };
}
