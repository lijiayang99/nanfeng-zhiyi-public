import { createHmac } from 'node:crypto';
import { RequestError, type AuthenticatedRequest } from './shared.ts';

type Session = AuthenticatedRequest['session'];

// Separate labels bind both results to one random HttpOnly session token.
// Neither output is a bearer token. Never derive the key from the public scope.
function derive(token:string, memberId:string, purpose:'scope'|'key') {
  return createHmac('sha256', token).update('nf/text-outbox/v1/'+memberId+'/'+purpose);
}
export function textScope(token:string, session:Session) {
  return session.remembered === true ? derive(token,session.id,'scope').digest('base64url') : undefined;
}
export function requireTextScope(token:string, session:Session, scope:unknown) {
  if (typeof scope !== 'string' || scope !== textScope(token,session)) throw new RequestError(401,'unauthorized');
  return scope;
}
export function textSession(token:string, session:Session, scope:unknown) {
  const sessionScope=requireTextScope(token,session,scope);
  return { sessionScope, memberId:session.id, remembered:true, expiresAt:session.expiresAt.getTime(),
    key:derive(token,session.id,'key').digest('base64') };
}
