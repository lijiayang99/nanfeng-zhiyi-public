import { advanceCursor, mergeMessages, withdrawn, type Message, type MessagePage, type Room } from '../../packages/contracts/chat.ts';
import type { ClientEvent, ServerEvent } from '../../packages/contracts/signaling.ts';
import { ApiError, expectedMember, request } from './api.ts';

export type Connection = 'connecting' | 'live' | 'retrying';
export type LiveHandlers = {
  recalls(seqs: ReadonlySet<number>): void;
  update(messages: Message[], older: boolean): void;
  connection(state: Connection): void;
  expired(): void;
  event(event: ServerEvent): void;
};

// HTTP history first, then WebSocket events. Reconnects fetch the missing seq
// range and merge by seq, so a dropped socket neither loses nor duplicates.
export function connect(handlers: LiveHandlers) {
  const member = expectedMember();
  const messages = new Map<number, Message>();
  let ready = false;
  let older = false;
  let cursor = 0;
  let socket: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let disconnectDelay = 500;
  let stopped = false;
  let syncNow: (() => void) | undefined;
  const lifetime = new AbortController();
  const publish = () => { if (ready && !stopped) handlers.update([...messages.values()].sort((a, b) => a.seq - b.seq), older); };

  // Receipt and recall events can arrive before a history page or POST response.
  const recalled = new Set<number>();
  const reads = new Set<number>();
  function markRead(seqs: number[]) {
    if (stopped) return;
    let changed = false;
    for (const seq of seqs) {
      if (recalled.has(seq)) continue;
      reads.add(seq);
      const message = messages.get(seq);
      if (message && !message.recalled && !message.readByPeer) {
        messages.set(seq, { ...message, readByPeer: true });
        changed = true;
      }
    }
    if (changed) publish();
  }
  function redact(m: Message) {
    if (recalled.has(m.seq)) return withdrawn(m);
    if (reads.has(m.seq) && !m.recalled) m = { ...m, readByPeer: true };
    if (m.replyTo && recalled.has(m.replyTo.seq)) return { ...m, replyTo: withdrawn(m.replyTo) };
    return m;
  }
  function recall(seqs: number[]) {
    if (stopped) return;
    const count = recalled.size;
    for (const seq of seqs) { recalled.add(seq); favorites.delete(seq); }
    if (count === recalled.size) return;
    for (const [seq, value] of messages) messages.set(seq, redact(value));
    handlers.recalls(new Set(recalled));
    publish();
  }
  function accept(message: Message) {
    // A delayed message POST must not reset an already published private flag.
    const favorite=messages.get(message.seq)?.favorite ?? favorites.get(message.seq)?.value;
    mergeMessages(messages, [redact(favorite===undefined ? message : {...message,favorite})]);
    if (!ready || stopped) return;
    cursor = advanceCursor(cursor, messages);
    publish();
    if (message.seq > cursor) syncNow?.();
  }

  function receive(data: string) {
    let event: ServerEvent;
    try { event = JSON.parse(data) as ServerEvent; } catch { return; }
    if (event?.type === 'read') { markRead(event.seqs); return; }
    if (event?.type === 'recall') { recall([event.seq]); return; }
    if (event && event.type === 'message') accept((event as { message: Message }).message);
    else if (event) {
      if (event.type === 'favorite') favorite(event.seq, event.favorite);
      handlers.event(event);
    }
  }

  // Keep only the last change for a sequence, scoped to this connection.
  // A page may still be loading when a same-account device toggles a star.
  let favoriteChange=0;
  const favorites = new Map<number,{stamp:number; value:boolean}>();
  function mergePage(page:MessagePage, stamp:number) {
    mergeMessages(messages,page.messages.map(message=>{
      const recent=favorites.get(message.seq);
      return redact(recent && recent.stamp>stamp ? {...message,favorite:recent.value} : message);
    }));
  }
  function favorite(seq: number, value: boolean, stamp=++favoriteChange) {
    if (stopped || recalled.has(seq)) return;
    favorites.set(seq,{stamp,value});
    const current = messages.get(seq);
    if (current && !current.recalled) { messages.set(seq, { ...current, favorite: value }); publish(); }
  }

  async function setFavorite(seq:number,value:boolean) {
    const stamp=favoriteChange;
    await request('me/favorites/'+seq, {
      method:'PUT', body:JSON.stringify({favorite:value}), signal:lifetime.signal,
    });
    if (stopped || recalled.has(seq)) return false;
    const recent=favorites.get(seq);
    // The socket can confirm our own write and a later edit before this response.
    if (!recent || recent.stamp<=stamp) {
      favorite(seq,value);
      return true;
    }
    if (recent.value===value) return true;
    // A conflicting snapshot may have run either before or after our PUT.
    // Ask about just this message. Never let that check undo a later event.
    const check=++favoriteChange;
    let ids:number[];
    try {
      ids=await request<number[]>('me/favorites?seqs='+seq,{signal:lifetime.signal});
    } catch (error) {
      if (error instanceof ApiError && error.status===401) throw error;
      return stopped || recalled.has(seq) ? false : 'unconfirmed' as const;
    }
    if (stopped || recalled.has(seq)) return false;
    if ((favorites.get(seq)?.stamp ?? 0)<check) favorite(seq,ids.includes(seq),check);
    return favorites.get(seq)?.value===value;
  }

  function open() {
    if (stopped) return;
    const ws = new WebSocket(new URL('/ws', location.href.replace(/^http/, 'ws')), member ? 'nf-member-' + member : undefined);
    socket = ws;
    const attempt = new AbortController();
    let syncing = false;
    const opening = setTimeout(() => ws.close(), 10_000);
    function sync() {
      if (syncing || attempt.signal.aborted || stopped) return;
      syncing = true;
      void (async () => {
        if (!ready) {
          const stamp=favoriteChange;
          const page = await request<MessagePage>('room/messages', { signal: attempt.signal });
          if (attempt.signal.aborted || stopped) return;
          mergePage(page,stamp);
          older = page.more;
          cursor = page.messages.at(-1)?.seq ?? 0;
          ready = true;
        } else {
          // after_seq only catches new messages. Recalls edit older rows in place.
          const changes = await request<number[]>('room/recalls', { signal: attempt.signal });
          if (attempt.signal.aborted) return;
          recall(changes);
          const cached=[...messages.keys()];
          for(let i=0;i<cached.length;i+=100){
            const batch=cached.slice(i,i+100);
            // Order reads by dispatch. A late batch cannot replace a newer
            // per-message check or a live event received while it was pending.
            const stamp=++favoriteChange;
            let ids:number[];
            try { ids=await request<number[]>('me/favorites?seqs='+batch.join(','),{signal:attempt.signal}); }
            catch (error) {
              if (error instanceof ApiError && error.status===401) throw error;
              break; // Legacy servers do not support this optional refresh.
            }
            if(attempt.signal.aborted || stopped)return;
            for(const seq of batch){
              const item=messages.get(seq);
              if (!item || item.recalled || (favorites.get(seq)?.stamp ?? 0)>stamp) continue;
              const value=ids.includes(seq);
              favorites.set(seq,{stamp,value});
              messages.set(seq,{...item,favorite:value});
            }
          }
          // Recheck only pending receipts for cached bubbles, including older pages.
          const pending = [...messages.values()].filter(m => !m.recalled && !m.readByPeer && m.origin !== 'system');
          for (let i = 0; i < pending.length; i += 100) {
            const ids = pending.slice(i, i + 100).map(m => m.seq);
            const seen = await request<number[]>('room/reads?seqs=' + ids.join(','), { signal: attempt.signal });
            if (attempt.signal.aborted) return;
            markRead(seen);
          }
          let next = cursor;
          let page: MessagePage;
          do {
            const stamp=favoriteChange;
            page = await request<MessagePage>(`room/messages?after_seq=${next}`, { signal: attempt.signal });
            if (attempt.signal.aborted || stopped) return;
            mergePage(page,stamp);
            next = page.messages.at(-1)?.seq ?? next;
          } while (page.more);
          cursor = Math.max(next, cursor);
        }
        cursor = advanceCursor(cursor, messages);
        publish();
        disconnectDelay = 500;
        handlers.connection('live');
      })().catch(error => {
        if (stopped || attempt.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) handlers.expired();
        ws.close();
      }).finally(() => { syncing = false; });
    }
    ws.onopen = () => { clearTimeout(opening); syncNow = sync; sync(); };
    ws.onmessage = event => { if (!stopped && !attempt.signal.aborted) receive(String(event.data)); };
    ws.onclose = event => {
      clearTimeout(opening);
      attempt.abort();
      syncNow = undefined;
      if (stopped) return;
      if (event.code === 1008) { handlers.expired(); return; }
      handlers.connection('retrying');
      // A failed upgrade cannot expose its HTTP status to the browser.
      void request<Room>('room', { signal: lifetime.signal }).then(current => {
        if (!stopped && member && current.me.id !== member) handlers.expired();
      }).catch((error: unknown) => {
        if (!stopped && error instanceof ApiError && error.status === 401) handlers.expired();
      });
      retry = setTimeout(open, disconnectDelay);
      disconnectDelay = Math.min(disconnectDelay * 2, 8000);
    };
  }
  const wake = () => {
    if (document.hidden || stopped) return;
    if (socket?.readyState === WebSocket.CLOSED) { clearTimeout(retry); open(); }
    else if (socket?.readyState === WebSocket.OPEN) syncNow?.();
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('pageshow', wake);
  window.addEventListener('online', wake);
  open();
  return {
    accept,
    markRead,
    recall,
    setFavorite,
    async reveal(seq: number) {
      while (!messages.has(seq) && older && !stopped) {
        const first = Math.min(...messages.keys());
        if (!Number.isFinite(first) || first <= seq) break;
        const stamp=favoriteChange;
        const page = await request<MessagePage>(`room/messages?before_seq=${first}`, { signal: lifetime.signal });
        if (stopped || !page.messages.length) break;
        mergePage(page,stamp);
        older = page.more;
      }
      publish();
      return messages.has(seq);
    },
    send(event: ClientEvent): boolean {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(event));
      return true;
    },
    async loadOlder(beforeMerge: () => void) {
      const first = Math.min(...messages.keys());
      if (!ready || !older || !Number.isFinite(first)) return;
      const stamp=favoriteChange;
      const page = await request<MessagePage>(`room/messages?before_seq=${first}`, { signal: lifetime.signal });
      if (stopped) return;
      beforeMerge();
      mergePage(page,stamp);
      older = page.more;
      publish();
    },
    close() {
      stopped = true;
      lifetime.abort();
      clearTimeout(retry);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('online', wake);
      socket?.close();
    },
  };
}
