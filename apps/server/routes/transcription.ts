import { createHmac, timingSafeEqual } from 'node:crypto';
import type { createTranscriptions } from '../transcription.ts';
import { json, RequestError, type AuthenticatedRoute } from './shared.ts';

// A stale tab must not authorize a new login, even for the same member.
// This per-session hint cannot authorize a request without its HttpOnly cookie.
export function transcriptionScope(token: string, member: string) {
  return createHmac('sha256', token).update('nf/transcription/http/v1/' + member).digest('base64url');
}

export function createTranscriptionRoute(service: ReturnType<typeof createTranscriptions>): AuthenticatedRoute {
  return async ({ req, res, method, pathname, url, session, digest, token }) => {
    const match = /^\/api\/room\/messages\/([^/]+)\/transcription$/.exec(pathname);
    if (!match || method !== 'POST') return;
    if (req.headers['x-nf-member'] !== session.id) throw new RequestError(401, 'unauthorized');
    if (!service.enabled) throw new RequestError(503, 'transcription_disabled');
    const scope = req.headers['x-nf-transcription-scope'];
    if (typeof scope !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(scope) ||
        !timingSafeEqual(Buffer.from(scope), Buffer.from(transcriptionScope(token, session.id)))) {
      throw new RequestError(401, 'unauthorized');
    }
    const seq = Number(match[1]);
    if (!/^[1-9]\d{0,9}$/.test(match[1]) || seq > 2147483647 || url.search ||
        req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      req.resume();
      throw new RequestError(400, 'invalid_transcription');
    }
    if (res.destroyed || req.aborted) return true;
    const client = new AbortController();
    const onClose = () => client.abort();
    res.once('close', onClose);
    req.once('aborted', onClose);
    try {
      const text = await service.run(session.id, digest, session.expiresAt, seq, client.signal);
      return res.destroyed || json(res, 200, { seq, text });
    } finally {
      res.off('close', onClose);
      req.off('aborted', onClose);
    }
  };
}
