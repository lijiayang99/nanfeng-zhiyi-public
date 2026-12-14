import { validIdeaChange } from '../../../packages/contracts/ideas.ts';
import { validTreasureChange } from '../../../packages/contracts/treasures.ts';
import { requireTextScope } from './textOutbox.ts';
import { historyDate, MAX_TEXT_LENGTH, validHistoryTime } from '../../../packages/contracts/chat.ts';
import { validArchiveCursor, validArchiveId, type ArchiveCursor, type ArchiveSearch } from '../../../packages/contracts/archive.ts';
import type { ContextTarget } from '../../../packages/contracts/context.ts';
import { validDate } from '../../../packages/contracts/anniversary.ts';
import type { DutyTimers } from '../duty.ts';
import type { MediaStore } from '../media.ts';
import type { Hub } from '../realtime.ts';
import type { HumanMessageInput, Store } from '../store.ts';
import { json, jsonBody, RequestError, uuid, type AuthenticatedRoute } from './shared.ts';

function cursor(query: URLSearchParams, key: string) {
  if (!query.has(key)) return null;
  const values = query.getAll(key);
  if (values.length !== 1 || !/^\d{1,10}$/.test(values[0]) || Number(values[0]) > 2147483647) {
    throw new RequestError(400, 'invalid_cursor');
  }
  return Number(values[0]);
}
function validSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function archiveCursor(query: URLSearchParams): ArchiveCursor | undefined {
  const [at, ordinal, id] = ['before_at', 'before_ordinal', 'before_id'].map(key => query.getAll(key));
  if (!at.length && !ordinal.length && !id.length) return undefined;
  if (at.length !== 1 || ordinal.length !== 1 || id.length !== 1 ||
      !/^-?\d{1,16}$/.test(at[0]) || !/^\d{1,16}$/.test(ordinal[0])) {
    throw new RequestError(400, 'invalid_cursor');
  }
  const before = { at: Number(at[0]), ordinal: Number(ordinal[0]), id: id[0] };
  if (!validArchiveCursor(before)) throw new RequestError(400, 'invalid_cursor');
  return before;
}
function searchParam(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  if (values.length > 1) throw new RequestError(400, 'invalid_search');
  return values[0];
}
function historySearch(query: URLSearchParams, allowSystem = false): ArchiveSearch {
  const q = searchParam(query, 'q')?.trim() ?? '';
  const filter = searchParam(query, 'filter');
  const date = searchParam(query, 'date');
  const fromTime = searchParam(query, 'from_time');
  const toTime = searchParam(query, 'to_time');
  const speakerId = searchParam(query, 'speaker_id');
  const bodyType = searchParam(query, 'body_type');
  if (q.length > MAX_TEXT_LENGTH || q.includes('\0') ||
      (filter !== undefined && filter !== 'search' && filter !== 'images' && filter !== 'favorites') ||
      (date !== undefined && !historyDate(date)) ||
      (fromTime !== undefined && !validHistoryTime(fromTime)) ||
      (toTime !== undefined && !validHistoryTime(toTime)) ||
      (fromTime !== undefined && toTime !== undefined && fromTime > toTime) ||
      (speakerId !== undefined && speakerId !== 'a' && speakerId !== 'b' && (!allowSystem || speakerId !== 'system')) ||
      (bodyType !== undefined && bodyType !== 'text' && bodyType !== 'image' && bodyType !== 'audio' && bodyType !== 'call')) {
    throw new RequestError(400, 'invalid_search');
  }
  return { q, filter, date, fromTime, toTime, speakerId, bodyType };
}
function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT_LENGTH || value.includes('\0') || !value.isWellFormed()) {
    throw new RequestError(400, 'invalid_message');
  }
  return value.trim();
}

export function createMessageRoutes(store: Store, hub: Hub, timers: DutyTimers, media: MediaStore,
  stopClip?: (id: string) => void, collectClips?: () => Promise<void>, cancelTranscription?: (seq: number) => void): AuthenticatedRoute {
  return async ({ req, res, url, pathname, method, digest, token, session }) => {
    if (pathname === '/api/room/context' && method === 'GET') {
      const query = url.searchParams;
      const id = searchParam(query, 'archive_id');
      const seq = cursor(query, 'seq');
      const direction = searchParam(query, 'direction') ?? 'around';
      if ([...query.keys()].some(key => !['archive_id', 'seq', 'direction'].includes(key)) ||
          (direction !== 'around' && direction !== 'before' && direction !== 'after')) {
        throw new RequestError(400, 'invalid_context');
      }
      let target: ContextTarget;
      if (id === undefined && validSeq(seq)) target = { kind: 'message', seq };
      else if (seq === null && validArchiveId(id)) target = { kind: 'archive', id };
      else throw new RequestError(400, 'invalid_context');
      const context = await store.messageContext(session.id, target, direction);
      if (context === 'missing') throw new RequestError(404, 'context_missing');
      if (context === 'recalled') throw new RequestError(410, 'message_recalled');
      return json(res, 200, context);
    }
    if (pathname === '/api/room/archive/revision' && method === 'GET') {
      return json(res, 200, { revision: await store.archiveRevision() });
    }
    if ((pathname === '/api/room/archive' || pathname === '/api/room/archive/search') && method === 'GET') {
      const query = url.searchParams;
      return json(res, 200, await store.archivePage(archiveCursor(query), historySearch(query, true)));
    }
    if (pathname === '/api/room/archive/days' && method === 'GET') {
      const before = url.searchParams.getAll('before_date');
      if (before.length && (before.length !== 1 || !validDate(before[0]))) {
        throw new RequestError(400, 'invalid_cursor');
      }
      return json(res, 200, await store.archiveDays(before[0]));
    }
    if (pathname === '/api/room/reads' && (method === 'PUT' || method === 'GET')) {
      const seqs = method === 'PUT' ? (await jsonBody(req)).seqs : url.searchParams.get('seqs')?.split(',').map(Number);
      if (!Array.isArray(seqs) || !seqs.length || seqs.length > 100 || !seqs.every(validSeq)) {
        throw new RequestError(400, 'invalid_receipts');
      }
      if (method === 'GET') return json(res, 200, await store.readStatus(seqs));
      const changed = await store.markRead(digest, seqs);
      if (!changed) throw new RequestError(401, 'unauthorized');
      if (changed.length) hub.broadcast({type: 'read', seqs: changed});
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/room/recalls' && method === 'GET') {
      return json(res, 200, await store.recalls());
    }
    const recallMatch = /^\/api\/room\/messages\/(\d{1,10})$/.exec(pathname);
    if (recallMatch && method === 'DELETE') {
      const seq = Number(recallMatch[1]);
      if (!validSeq(seq)) throw new RequestError(400, 'invalid_message');
      const result = await store.recall(digest, seq);
      if (typeof result === 'string') throw new RequestError(result === 'unauthorized' ? 401 : 403, result);
      if (result.changed) {
        cancelTranscription?.(seq);
        if(result.clipId)stopClip?.(result.clipId);
        timers.cancelTrigger(seq);
        hub.broadcast({ type: 'recall', seq });
        if(result.clipId)await collectClips?.();
        if (result.key) await media.remove(result.key);
      }
      return json(res, 200, { seq });
    }
    if (pathname==='/api/me/ideas' && method==='GET') {
      const before=cursor(url.searchParams,'before_seq');
      if ((before!==null && !validSeq(before)) || [...url.searchParams.keys()].some(key=>key!=='before_seq'))
        throw new RequestError(400,'invalid_cursor');
      return json(res,200,await store.ideas(session.id,before));
    }
    const ideaMatch=/^\/api\/me\/ideas\/(\d{1,10})$/.exec(pathname);
    if (ideaMatch && (method==='GET' || method==='PUT')) {
      const seq=Number(ideaMatch[1]);
      if (!validSeq(seq) || url.search) throw new RequestError(400,'invalid_idea');
      if (method==='GET') {
        const current=await store.ideaState(session.id,seq);
        if (!current) throw new RequestError(404,'not_found');
        return json(res,200,current);
      }
      const body=await jsonBody(req);
      if (!validIdeaChange(body)) throw new RequestError(400,'invalid_idea');
      const result=await store.changeIdea(digest,seq,body);
      if (typeof result==='string')
        throw new RequestError(({unauthorized:401,not_found:404,conflict:409,invalid_idea:400})[result],result);
      if (result.changed) hub.sendTo(session.id,{type:'ideas'});
      return json(res,200,result.state);
    }
    if (pathname==='/api/room/treasures' && method==='GET') {
      const before=cursor(url.searchParams,'before_seq');
      if ((before!==null && !validSeq(before)) || [...url.searchParams.keys()].some(key=>key!=='before_seq'))
        throw new RequestError(400,'invalid_cursor');
      return json(res,200,await store.treasures(session.id,before));
    }
    const treasureMatch=/^\/api\/room\/treasures\/(\d{1,10})$/.exec(pathname);
    if (treasureMatch && (method==='GET' || method==='PUT')) {
      const seq=Number(treasureMatch[1]);
      if (!validSeq(seq) || url.search) throw new RequestError(400,'invalid_treasure');
      if (method==='GET') {
        const current=await store.treasureState(session.id,seq);
        if (!current) throw new RequestError(404,'not_found');
        return json(res,200,current);
      }
      const body=await jsonBody(req);
      if (!validTreasureChange(body)) throw new RequestError(400,'invalid_treasure');
      const result=await store.changeTreasure(digest,seq,body);
      if (typeof result==='string')
        throw new RequestError(({unauthorized:401,not_found:404,conflict:409,invalid_treasure:400})[result],result);
      if (result.changed) hub.broadcast({type:'treasures'});
      return json(res,200,result.state);
    }
    if(pathname==='/api/me/favorites' && method==='GET'){
      const seqs=searchParam(url.searchParams,'seqs')?.split(',').map(Number);
      if(!seqs?.length||seqs.length>100||!seqs.every(validSeq))throw new RequestError(400,'invalid_favorite');
      return json(res,200,await store.favoriteStatus(session.id,seqs));
    }
    const favoriteMatch = /^\/api\/me\/favorites\/(\d{1,10})$/.exec(pathname);
    if (favoriteMatch && method === 'PUT') {
      const seq = Number(favoriteMatch[1]);
      const input = await jsonBody(req);
      if (!validSeq(seq) || Object.keys(input).length !== 1 || typeof input.favorite !== 'boolean') {
        throw new RequestError(400, 'invalid_favorite');
      }
      const result = await store.favorite(digest, seq, input.favorite);
      if (result !== 'ok') throw new RequestError(result === 'unauthorized' ? 401 : 404, result);
      const entry = { seq, favorite: input.favorite };
      hub.sendTo(session.id, { type: 'favorite', ...entry });
      return json(res, 200, entry);
    }
    if (pathname === '/api/room/messages' && method === 'GET') {
      const query = url.searchParams;
      const after = cursor(query, 'after_seq');
      const before = cursor(query, 'before_seq');
      if (after !== null && before !== null) throw new RequestError(400, 'invalid_cursor');
      const { q, filter, ...search } = historySearch(query);
      return json(res, 200, await store.history(after, before, session.id, q, filter, search));
    }
    if (pathname === '/api/room/messages' && method === 'POST') {
      const input = await jsonBody(req);
      const allowed = new Set(['clientMessageId', 'body', 'attachmentId', 'replyToSeq', 'replyPolicy', 'textScope']);
      if (Object.keys(input).some(key => !allowed.has(key))) throw new RequestError(400, 'invalid_message');
      const clientMessageId = uuid(input.clientMessageId);
      if (!clientMessageId) throw new RequestError(400, 'invalid_message');
      // Older clients omit the scope. A scoped replay must fail closed even
      // when another tab has logged back in as the same person.
      if ('textScope' in input) requireTextScope(token,session,input.textScope);
      const hasBody = input.body !== undefined;
      const hasAttachment = input.attachmentId !== undefined;
      if (hasBody === hasAttachment) throw new RequestError(400, 'invalid_message');
      let writeInput: HumanMessageInput;
      if (hasBody) {
        writeInput = { text: text(input.body), attachmentId: null };
      } else {
        const attachmentId = uuid(input.attachmentId);
        if (!attachmentId) throw new RequestError(400, 'invalid_message');
        writeInput = { text: null, attachmentId };
      }
      const { replyToSeq = null, replyPolicy = 'allow-ai' } = input;
      if (replyToSeq !== null && !validSeq(replyToSeq)) throw new RequestError(400, 'invalid_reply');
      if (replyPolicy !== 'allow-ai' && replyPolicy !== 'human-only') throw new RequestError(400, 'invalid_policy');
      writeInput.replyToSeq = replyToSeq;
      writeInput.replyPolicy = replyPolicy;
      const result = await store.write(digest, clientMessageId, writeInput);
      if ('error' in result) {
        throw new RequestError(result.error === 'unauthorized' ? 401 : result.error === 'client_id_conflict' ? 409 : 400, result.error);
      }
      if (result.kind === 'inserted') {
        hub.broadcast({ type: 'message', message: result.message });
        if (result.job) timers.schedule(result.job);
        void store.push.notify(session.id === 'a' ? 'b' : 'a').catch(() => {});
      }
      return json(res, result.kind === 'inserted' ? 201 : 200, result.message);
    }
  };
}
