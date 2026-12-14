import type { Room } from '../../../packages/contracts/chat.ts';
import { ApiError, request } from '../api.ts';
import { createTextOutbox, retireTextOutboxScope, TEXT_OUTBOX_MAX_AGE, type SubmittedText, type TextOutbox, type VerifiedTextOutboxSession } from './textOutbox.ts';
import type { TextHold } from './textOutboxStorage.ts';

type Grant = Omit<VerifiedTextOutboxSession, 'key'> & { key: string };
const cancellationPrefix = 'nf-text-cancel:v1:';
const validId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

export function sweepTextCancellations() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(cancellationPrefix) && Number(localStorage.getItem(key)) <= Date.now()) localStorage.removeItem(key);
    }
  } catch { /* An embedded browser may deny storage access. */ }
}

export function sessionTextOutbox(room: Room, onExit: () => void) {
  const { textScope, me: { id: memberId } } = room;
  if (!textScope || !/^[A-Za-z0-9_-]{22,128}$/.test(textScope) || (memberId !== 'a' && memberId !== 'b')) return;
  const controller = new AbortController();
  let store: TextOutbox | undefined;
  let loading: Promise<TextOutbox | undefined> | undefined;
  let expiresAt = 0;
  let canReplay = true;
  let channel: BroadcastChannel | undefined;
  const cancelKey = cancellationPrefix + textScope + ':';
  const cancellations = new Set<string>();
  try { channel = new BroadcastChannel('nf-text-outbox:' + textScope); } catch { /* Older webviews. */ }

  function authorize(recheck = false) {
    if (controller.signal.aborted || (recheck && !canReplay) || !globalThis.crypto?.subtle) return Promise.resolve(undefined);
    if (!recheck && store && expiresAt > Date.now()) return Promise.resolve(store);
    if (loading) return loading;
    loading = request<Grant>('session/text-outbox', {
      method: 'POST', body: JSON.stringify({ textScope }), signal: controller.signal,
    }).then(async grant => {
      if (controller.signal.aborted || grant?.memberId !== memberId || grant.sessionScope !== textScope ||
          grant.remembered !== true || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= Date.now() ||
          typeof grant.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(grant.key)) return;
      if (store) {
        expiresAt = Math.max(expiresAt, grant.expiresAt);
        store.renew(expiresAt);
        return store;
      }
      const bytes = Uint8Array.from(atob(grant.key), c => c.charCodeAt(0));
      let key: CryptoKey;
      try { key = await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']); }
      finally { bytes.fill(0); }
      if (controller.signal.aborted) return;
      const next = createTextOutbox({ memberId, sessionScope: textScope, expiresAt: grant.expiresAt, remembered: true, key });
      if (!next) return;
      store = next;
      expiresAt = grant.expiresAt;
      return next;
    }).catch(error => {
      if (!controller.signal.aborted && error instanceof ApiError && error.status === 401) onExit();
      return undefined;
    }).finally(() => { loading = undefined; });
    return loading;
  }

  function close() {
    controller.abort();
    store?.close();
    channel?.close();
    channel = undefined;
  }

  return {
    scope: textScope,
    signal: controller.signal,
    authorize,
    canReplay: () => canReplay,
    isDurable: (id: string) => canReplay && !cancellations.has(id) && store?.isDurable(id) === true,
    setScopeAvailable(available: boolean) {
      const restored = !canReplay && available;
      canReplay = available;
      return restored;
    },
    hold(message: SubmittedText, reason: TextHold) {
      if (store) return store.hold(message, reason);
      return loading?.then(loaded => loaded?.hold(message, reason)) ?? Promise.resolve();
    },
    markCanceled(id: string) {
      if (!validId(id)) return;
      cancellations.add(id);
      const deadline = Math.min(expiresAt || Infinity, Date.now() + TEXT_OUTBOX_MAX_AGE);
      try { localStorage.setItem(cancelKey + id, String(deadline)); } catch { /* Keep this document and any live tabs stopped. */ }
      channel?.postMessage({ canceled: id });
    },
    wasCanceled(id: string) {
      if (cancellations.has(id)) return true;
      try { return Number(localStorage.getItem(cancelKey + id)) > Date.now(); }
      catch { return false; }
    },
    close,
    retire() {
      close();
      // Clear a prior document's ciphertext even if the new grant was refused.
      void retireTextOutboxScope(memberId, textScope, expiresAt);
    },
    async forget(ids: string[]) {
      if (!ids.length) return false;
      const current = store ?? await loading;
      const forgotten = await current?.forget(ids);
      if (forgotten && channel) channel.postMessage(ids);
      return forgotten === true;
    },
    watchChanges(forgotten: (ids: string[]) => void, canceled: (id: string) => void) {
      const current = channel;
      const listener = ({ data }: MessageEvent) => {
        if (Array.isArray(data) && data.length <= 32 && data.every(validId)) forgotten(data);
        else if (validId(data?.canceled)) { cancellations.add(data.canceled); canceled(data.canceled); }
      };
      const storage = ({ key, newValue }: StorageEvent) => {
        if (!key?.startsWith(cancelKey) || Number(newValue) <= Date.now()) return;
        const id = key.slice(cancelKey.length);
        if (validId(id)) { cancellations.add(id); canceled(id); }
      };
      current?.addEventListener('message', listener);
      window.addEventListener('storage', storage);
      return () => {
        current?.removeEventListener('message', listener);
        window.removeEventListener('storage', storage);
      };
    },
  };
}

export type SessionTextOutbox = NonNullable<ReturnType<typeof sessionTextOutbox>>;
