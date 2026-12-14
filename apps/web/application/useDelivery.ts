import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Message } from '../../../packages/contracts/chat.ts';
import { ApiError, expectedMember, request, upload } from '../api.ts';
import type { connect } from '../live.ts';
import type { Outgoing } from '../room/PendingMessages.tsx';
import type { MediaDraft } from '../composer/draft.ts';
import type { SessionTextOutbox } from './textOutboxSession.ts';
import type { RestoredText } from './textOutbox.ts';

async function within<T>(work: Promise<T>, time: number, fallback: T) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work, new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), time); })]); }
  finally { clearTimeout(timer); }
}

export function useDelivery(live: RefObject<ReturnType<typeof connect>|null>, onExit:()=>void, setNotice:(s:string)=>void,
  outbox?: SessionTextOutbox) {
  const [outgoing,setOutgoing]=useState<Outgoing[]>([]);
  const urls=useRef(new Set<string>());
  // React can dispatch a second click before the pending row re-renders.
  // Keep the current attempt by identity, as for each media batch head.
  const texts = useRef(new Map<string, Outgoing>());
  const sendingText = useRef(new Map<string, { controller: AbortController; result: Promise<boolean> }>());
  const savingText = useRef(new Set<string>());
  const savedText = useRef(new Set<string>());
  const discardingText = useRef(new Set<string>());
  const stoppedText = useRef(new Set<string>());
  const manualText = useRef(new Set<string>());
  const recoveryOrder = useRef<string[]>([]);
  const confirmed = useRef(new Set<string>());
  const paused = useRef(false);
  const replaying = useRef(false);
  const replayQueued = useRef<boolean>(undefined);
  const wake = useRef<{ id: string; timer: ReturnType<typeof setTimeout> }>(undefined);
  const mediaBatches = useRef<Outgoing[][]>([]);
  const deliveringMedia = useRef(false);
  useEffect(()=>{
    const owned=urls.current;
    return ()=>{for(const url of owned)URL.revokeObjectURL(url);owned.clear();};
  },[]);
  function removeTexts(ids: ReadonlySet<string>) {
    const removed: string[] = [];
    for (const id of texts.current.keys()) {
      if (!ids.has(id)) continue;
      texts.current.delete(id);
      savedText.current.delete(id);
      stoppedText.current.delete(id);
      sendingText.current.get(id)?.controller.abort();
      removed.push(id);
    }
    return removed;
  }
  useEffect(() => outbox?.watchChanges(ids => {
    const idsSet = new Set(ids);
    const removed = new Set(removeTexts(idsSet));
    if (removed.size) setOutgoing(previous => previous.filter(item => !removed.has(item.clientMessageId)));
    if (finishRecovered(idsSet)) void resumeText();
  }, id => {
    stoppedText.current.add(id);
    sendingText.current.get(id)?.controller.abort();
  }), [outbox]);
  useEffect(() => () => { clearTimeout(wake.current?.timer); wake.current = undefined; }, [outbox]);

  function finishRecovered(ids: ReadonlySet<string>) {
    if (wake.current && ids.has(wake.current.id)) {
      clearTimeout(wake.current.timer);
      wake.current = undefined;
    }
    const previous = recoveryOrder.current;
    recoveryOrder.current = previous.filter(id => !ids.has(id));
    return previous.length !== recoveryOrder.current.length;
  }

  function accepted(ids:Set<string>, fromTimeline = false) {
    if (fromTimeline) confirmed.current = ids;
    const removed = removeTexts(ids);
    if (removed.length) void outbox?.forget(removed);
    mediaBatches.current = mediaBatches.current
      .map(batch => batch.filter(item => !ids.has(item.clientMessageId)))
      .filter(batch => batch.length > 0);
    setOutgoing(prev => {
      const remaining = prev.filter(item => !ids.has(item.clientMessageId));
      return remaining.length === prev.length ? prev : remaining;
    });
    advanceMedia();
    if (finishRecovered(ids) && !replaying.current) void resumeText();
  }
  useEffect(() => {
    const used = new Set(outgoing.map(item => item.media?.url));
    for (const url of urls.current) if (!used.has(url)) { URL.revokeObjectURL(url); urls.current.delete(url); }
  }, [outgoing]);

  // Only the head of a batch may upload. A failed head waits for retry,
  // acknowledgement after reconnect, or cancellation before siblings start.
  function advanceMedia() {
    const handle = live.current;
    if (deliveringMedia.current || !handle) return;
    const next = mediaBatches.current.find(([head]) => !head.failed)?.[0];
    if (!next) return;
    deliveringMedia.current = true;
    void deliver(next, handle).finally(() => {
      deliveringMedia.current = false;
      advanceMedia();
    });
  }

  function updateItem(next: Outgoing) {
    if (!next.media) {
      if (!texts.current.has(next.clientMessageId)) return;
      texts.current.set(next.clientMessageId, next);
    }
    const batch = mediaBatches.current.find(([head]) => head.clientMessageId === next.clientMessageId);
    if (batch) batch[0] = next;
    setOutgoing(prev => prev.map(item => item.clientMessageId === next.clientMessageId ? next : item));
  }

  // A rejected reply never committed. Only an explicit action on that
  // failure may change the payload. Keep IDs, attachment and reply policy.
  function withoutReply(item: Outgoing): Outgoing {
    return {...item, failed:false, replyToSeq:undefined, blockedByReply:undefined, manualOnly:undefined};
  }

  async function discardStoredText(item: Outgoing) {
    const id = item.clientMessageId;
    if (!outbox || (!savedText.current.has(id) && !savingText.current.has(id))) return true;
    if (discardingText.current.has(id)) return false;
    discardingText.current.add(id);
    try {
      const removed = await within(outbox.forget([id]), 1500, false);
      if (removed) savedText.current.delete(id);
      return removed;
    } finally {
      discardingText.current.delete(id);
    }
  }

  async function manualRetry(item: Outgoing, handle: ReturnType<typeof connect>) {
    const id = item.clientMessageId;
    if (manualText.current.has(id)) return;
    const canceled = () => stoppedText.current.has(id) || outbox?.wasCanceled(id);
    manualText.current.add(id);
    try {
      let next: Outgoing = { ...item, failed: false };
      const checked = () => texts.current.get(id) === item && !outbox?.signal.aborted &&
        !discardingText.current.has(id) && !paused.current && live.current === handle;
      if (outbox && (savedText.current.has(id) || savingText.current.has(id))) {
        const storage = await within(outbox.authorize(), 1500, undefined);
        if (!storage || !checked()) return;
        const saved = await within(storage.lookup(id), 1500, undefined);
        if (!checked()) return;
        if (saved === null) {
          // Expiry and eviction are not receipts. Only a fresh manual action
          // can send the still-visible in-memory row, with its original ID.
          if (canceled()) { accepted(new Set([id])); return; }
          savedText.current.delete(id);
          next = item.blockedByReply ? withoutReply(item) : next;
          updateItem(next);
          await rememberAndSend(next);
          return;
        }
        if (!saved || canceled()) return;
        if (saved.held === 'reply') {
          if (!item.blockedByReply) {
            updateItem({ ...item, failed: true, blockedByReply: true, manualOnly: true });
            return;
          }
          if (!await within(storage.rewriteWithoutReply(id), 1500, false) || !checked()) return;
          next = withoutReply(item);
        } else if (saved.replyToSeq !== item.replyToSeq) {
          next = { ...withoutReply(item), text: saved.text, replyToSeq: saved.replyToSeq, replyPolicy: saved.replyPolicy };
        }
      } else if (item.blockedByReply) {
        updateItem(withoutReply(item));
        const rewritten = texts.current.get(id);
        if (rewritten) await rememberAndSend(rewritten);
        return;
      }
      if (!checked() || canceled()) return;
      updateItem(next);
      await sendText(next, handle);
    } finally { manualText.current.delete(id); }
  }

  function sendItem(item: Outgoing) {
    const handle = live.current;
    if (!handle) return;
    if (!item.media) {
      if (texts.current.get(item.clientMessageId) !== item || discardingText.current.has(item.clientMessageId) || item.waitingForEarlier) return;
      if (item.failed) void manualRetry(item, handle);
      else void sendText(item, handle);
      return;
    }
    const batch = mediaBatches.current.find(([head]) => head === item);
    if (!batch || !item.failed) return;
    if (item.blockedByReply) {
      const updated = new Map(batch.map(entry => [entry.clientMessageId, withoutReply(entry)]));
      mediaBatches.current = mediaBatches.current.map(group => group === batch ? [...updated.values()] : group);
      setOutgoing(prev => prev.map(entry => updated.get(entry.clientMessageId) ?? entry));
    } else updateItem({ ...item, failed: false });
    advanceMedia();
  }

  async function sendText(item: Outgoing, handle: ReturnType<typeof connect>) {
    if (paused.current || outbox?.signal.aborted || handle !== live.current || sendingText.current.has(item.clientMessageId) ||
        discardingText.current.has(item.clientMessageId) || stoppedText.current.has(item.clientMessageId) ||
        outbox?.wasCanceled(item.clientMessageId) ||
        !texts.current.has(item.clientMessageId)) return false;
    const attempt = new AbortController();
    const abort = () => attempt.abort();
    outbox?.signal.addEventListener('abort', abort, { once: true });
    const result = deliver(item, handle, attempt.signal);
    sendingText.current.set(item.clientMessageId, { controller: attempt, result });
    try { return await result; }
    finally {
      sendingText.current.delete(item.clientMessageId);
      outbox?.signal.removeEventListener('abort', abort);
    }
  }

  async function deliver(item: Outgoing, handle: ReturnType<typeof connect>, signal?: AbortSignal) {
    let attachmentId = item.attachmentId;
    try {
      if (item.media && !attachmentId) attachmentId = (await upload(item.media.kind, item.media.blob)).id;
      if (handle !== live.current || signal?.aborted) return false;
      const message = await request<Message>('room/messages', {
        method: 'POST', signal, body: JSON.stringify({
          clientMessageId: item.clientMessageId, replyToSeq: item.replyToSeq, replyPolicy: item.replyPolicy,
          ...(attachmentId ? { attachmentId } : { body: item.text }),
          ...(!item.media && outbox ? { textScope: outbox.scope } : {}),
        })
      });
      if (handle !== live.current || signal?.aborted) return false;
      // An unrelated success is not a receipt. Retry the original payload,
      // or let the live channel reconcile it if the server did commit.
      if (message?.clientMessageId !== item.clientMessageId || message.speakerId !== expectedMember() ||
          message.origin !== 'human' || !Number.isSafeInteger(message.seq) || message.seq < 1 ||
          !Number.isFinite(Date.parse(message.createdAt)) ||
          (message.recalled && (message.body !== null || message.attachment !== null)) ||
          (!message.recalled && (message.bodyType !== (item.media?.kind ?? 'text') ||
            message.body !== item.text || message.attachment?.id !== attachmentId ||
            message.replyTo?.seq !== item.replyToSeq || message.replyPolicy !== item.replyPolicy))) {
        throw Error('invalid_message_receipt');
      }
      accepted(new Set([item.clientMessageId]));
      handle.accept(message);
      return true;
    } catch (error) {
      if (handle !== live.current || outbox?.signal.aborted) return false;
      if (signal?.aborted) {
        updateItem({ ...item, failed: true });
        return false;
      }
      if (error instanceof ApiError && error.status === 401) {
        mediaBatches.current = [];
        onExit();
        return false;
      }
      if (error instanceof ApiError && error.messageError === 'invalid_reply' && item.replyToSeq) {
        if (!item.media && item.text && outbox) await within(outbox.hold({ ...item, text: item.text }, 'reply'), 500, undefined);
        updateItem({ ...item, attachmentId, failed:true, blockedByReply:true });
        return false;
      }
      if (!item.media && error instanceof ApiError && error.status >= 400 && error.status < 500 &&
          ![408, 425, 429].includes(error.status)) {
        if (item.text && outbox) await within(outbox.hold({ ...item, text: item.text }, 'permanent'), 500, undefined);
        updateItem({ ...item, failed: true, manualOnly: true });
        return false;
      }
      if (error instanceof ApiError && error.messageError === 'invalid_attachment') attachmentId = undefined;
      if (error instanceof ApiError && error.status === 507) setNotice('服务器空间不足，请保留原文件，稍后重试。');
      updateItem({ ...item, attachmentId, failed: true });
      return false;
    }
  }

  async function rememberAndSend(item: Outgoing) {
    if (outbox && item.text) {
      const pending = outbox.authorize().then(async storage => {
        const id = item.clientMessageId;
        const current = texts.current.get(id);
        if (!storage || !current || !item.text || outbox.signal.aborted ||
            outbox.wasCanceled(id) || stoppedText.current.has(id) ||
            current.text !== item.text || current.replyToSeq !== item.replyToSeq ||
            current.replyPolicy !== item.replyPolicy) return;
        savingText.current.add(id);
        try {
          const saved = await storage.rememberSent({ clientMessageId: id, text: item.text,
            replyToSeq: item.replyToSeq, replyPolicy: item.replyPolicy },
            current.blockedByReply ? 'reply' : current.manualOnly ? 'permanent' : undefined);
          if (saved && texts.current.has(id)) savedText.current.add(id);
        } finally { savingText.current.delete(id); }
      });
      await within(pending, 500, undefined);
    }
    if (texts.current.get(item.clientMessageId) === item) sendItem(item);
  }

  function retryAt(id: string, until: number) {
    if (wake.current) return;
    const timer = setTimeout(() => {
      wake.current = undefined;
      void resumeText(false);
    }, Math.max(0, until - Date.now()));
    wake.current = { id, timer };
  }

  async function resumeText(allowWake = true) {
    if (!outbox || outbox.signal.aborted || !outbox.canReplay() || paused.current || document.hidden) return;
    if (replaying.current) { replayQueued.current = (replayQueued.current ?? false) || allowWake; return; }
    replaying.current = true;
    try {
      const handle = live.current;
      const storage = await outbox.authorize(true);
      if (!storage || !handle) return;
      const active = () => handle === live.current && !outbox.signal.aborted && outbox.canReplay() && !paused.current && !document.hidden;
      const restored = await storage.restore();
      if (!active()) return;
      // Cleanup must not wait behind a rejected message or a missing quote.
      // Mark the entire batch before yielding, then delete in one transaction.
      const canceled = (id: string) => outbox.wasCanceled(id) || stoppedText.current.has(id);
      const cleanup = restored.map(row => row.clientMessageId).filter(canceled);
      if (cleanup.length) {
        for (const id of cleanup) outbox.markCanceled(id);
        if (await within(outbox.forget(cleanup), 1500, false)) accepted(new Set(cleanup));
        if (!active()) return;
      }
      const unconfirmed = restored.filter(row => {
        if (canceled(row.clientMessageId)) return false;
        if (!confirmed.current.has(row.clientMessageId)) return true;
        void outbox.forget([row.clientMessageId]);
        return false;
      });
      stageRecovered(unconfirmed);
      for (const message of unconfirmed) {
        const id = message.clientMessageId;
        if (!active()) return;
        const item = texts.current.get(id);
        if (!item || confirmed.current.has(id) || canceled(id)) continue;
        if (sendingText.current.has(id) || manualText.current.has(id) || discardingText.current.has(id)) break;
        if (item.blockedByReply || item.manualOnly) { updateItem({ ...item, waitingForEarlier: false }); break; }
        const claim = await storage.claim(message);
        if (!active()) return;
        if (claim.state !== 'send') {
          if (allowWake && claim.state === 'wait') retryAt(id, claim.until);
          if (texts.current.get(id) === item && !item.failed) updateItem({ ...item, waitingForEarlier: true });
          break;
        }
        if (!active() || texts.current.get(id) !== item || manualText.current.has(id) ||
            discardingText.current.has(id) || stoppedText.current.has(id)) break;
        const next = { ...item, failed: false, waitingForEarlier: false };
        updateItem(next);
        // The live acknowledgment can remove the row and cancel its HTTP
        // request before the response arrives. The queue may still advance.
        if (!await sendText(next, handle) && texts.current.has(id) && !confirmed.current.has(id)) {
          const failed = texts.current.get(id);
          if (allowWake && active() && failed && !failed.manualOnly && !failed.blockedByReply && !outbox.wasCanceled(id)) {
            retryAt(id, Math.max(claim.until, Date.now() + 1000));
          }
          break;
        }
      }
    } finally {
      replaying.current = false;
      const queued = replayQueued.current;
      replayQueued.current = undefined;
      if (queued !== undefined) void resumeText(queued);
    }
  }

  function stageRecovered(rows: RestoredText[]) {
    recoveryOrder.current = rows.map(row => row.clientMessageId);
    const additions: Outgoing[] = [];
    for (const [index, { held, ...message }] of rows.entries()) {
      const id = message.clientMessageId;
      savedText.current.add(id);
      if (sendingText.current.has(id) || manualText.current.has(id) || discardingText.current.has(id)) continue;
      const item = texts.current.get(id);
      const sameReply = item?.replyToSeq === message.replyToSeq;
      const next = { ...item, ...message, media: null, failed: !!held || !!item?.failed,
        blockedByReply: held === 'reply' || (sameReply && item?.blockedByReply === true),
        manualOnly: held === 'permanent' || (sameReply && item?.manualOnly === true), waitingForEarlier: index > 0 };
      texts.current.set(id, next);
      if (item) updateItem(next);
      else additions.push(next);
    }
    if (additions.length) setOutgoing(previous => [...previous, ...additions]);
  }

  function pauseText() {
    paused.current = true;
    for (const { controller } of sendingText.current.values()) controller.abort();
  }
  function enqueue(text: string | null, media: MediaDraft[], reply:Message|undefined, humanOnly:boolean) {
    const batchId = media.length > 1 ? crypto.randomUUID() : undefined;
    const items: Outgoing[] = (media.length ? media : [null]).map(file => ({
      clientMessageId: crypto.randomUUID(), batchId, text, media: file, failed: false,
      replyToSeq: reply?.seq, replyPolicy: humanOnly ? 'human-only' : 'allow-ai'
    }));
    for (const file of media) urls.current.add(file.url);
    setOutgoing(prev => [...prev, ...items]);
    if (media.length) {
      mediaBatches.current.push(items);
      advanceMedia();
    } else {
      texts.current.set(items[0].clientMessageId, items[0]);
      void rememberAndSend(items[0]);
    }
  }

  function cancel(item: Outgoing) {
    if ((!item.failed && !item.waitingForEarlier) || (!item.media && texts.current.get(item.clientMessageId) !== item)) return;
    if (!item.media) {
      stoppedText.current.add(item.clientMessageId);
      outbox?.markCanceled(item.clientMessageId);
      void discardStoredText(item).then(removed => {
        if (removed && texts.current.get(item.clientMessageId) === item) accepted(new Set([item.clientMessageId]));
      });
      return;
    }
    const batch = mediaBatches.current.find(([head]) => head === item);
    if (!batch) return;
    // Cancelling one photo never authorizes the rest to drop the quote.
    if (item.blockedByReply && batch.length > 1) {
      const next = { ...batch[1], failed:true, blockedByReply:true };
      batch[1] = next;
      setOutgoing(prev => prev.map(entry => entry.clientMessageId === next.clientMessageId ? next : entry));
    }
    accepted(new Set([item.clientMessageId]));
  }

  return {outgoing,accepted,enqueue,sendItem,cancel,resumeText,pauseText,
    unpauseText() { paused.current = false; void resumeText(); }};
}
