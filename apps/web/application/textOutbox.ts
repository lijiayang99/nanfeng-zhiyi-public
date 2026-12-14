import { MAX_TEXT_LENGTH, type ReplyPolicy } from '../../../packages/contracts/chat.ts';
import {
  browserTextOutboxStorage, currentTextBucket, type SealedText, type TextHold, type TextOutboxStorage,
} from './textOutboxStorage.ts';

export const TEXT_OUTBOX_MAX_AGE = 24 * 60 * 60 * 1000;
export const TEXT_OUTBOX_MAX_ITEMS = 32;
const AUTO_RETRY_INTERVAL = 10_000;

export type VerifiedTextOutboxSession = {
  memberId: 'a' | 'b';
  sessionScope: string;
  expiresAt: number;
  remembered: boolean;
  key: CryptoKey;
};

// The send action supplies this projection. Drafts, attachment handles and
// quoted-message contents never enter storage.
export type SubmittedText = {
  clientMessageId: string;
  text: string;
  replyToSeq?: number;
  replyPolicy: ReplyPolicy;
};

export type RestoredText = SubmittedText & { held?: TextHold };
type ReplayClaim = { state: 'stop' } | { state: 'wait' | 'send'; until: number };
const noReplay: ReplayClaim = { state: 'stop' };

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const invalidText = /[\0\uD800-\uDFFF]/u;
const textKeys = new Set(['clientMessageId', 'text', 'replyToSeq', 'replyPolicy']);
const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });

function submittedText(input: unknown): SubmittedText | undefined {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !textKeys.has(key))) return;
  const { clientMessageId, text, replyToSeq, replyPolicy } = input as Partial<SubmittedText>;
  if (typeof clientMessageId !== 'string' || !idPattern.test(clientMessageId) || typeof text !== 'string' ||
    !text.trim() || text.length > MAX_TEXT_LENGTH || invalidText.test(text) ||
    (replyToSeq !== undefined && (!Number.isSafeInteger(replyToSeq) || replyToSeq < 1)) ||
    (replyPolicy !== 'allow-ai' && replyPolicy !== 'human-only')) return;
  return { clientMessageId, text, replyToSeq, replyPolicy };
}

function associatedData(scope: string, record: Pick<SealedText, 'id' | 'submittedAt' | 'expiresAt'>) {
  return encode.encode(JSON.stringify(['nf-text-outbox-v1', scope, record.id, record.submittedAt, record.expiresAt]));
}

function sameText(message: SubmittedText | undefined, expected: SubmittedText) {
  return !!message && message.text === expected.text && message.replyPolicy === expected.replyPolicy && message.replyToSeq === expected.replyToSeq;
}

export function createTextOutbox(session: VerifiedTextOutboxSession | undefined, options: {
  storage?: TextOutboxStorage;
  now?: () => number;
} = {}) {
  const now = options.now ?? Date.now;
  const crypto = globalThis.crypto;
  if (!session || session.remembered !== true || !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= now() ||
    (session.memberId !== 'a' && session.memberId !== 'b') ||
    typeof session.sessionScope !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(session.sessionScope) ||
    !crypto?.subtle || session.key?.type !== 'secret' || session.key.algorithm.name !== 'AES-GCM' || session.key.extractable ||
    (session.key.algorithm as AesKeyAlgorithm).length !== 256 ||
    !session.key.usages.includes('encrypt') || !session.key.usages.includes('decrypt')) return;
  const storage = options.storage ?? browserTextOutboxStorage();
  if (!storage) return;
  const { memberId, sessionScope } = session;
  let sessionExpiresAt = session.expiresAt;
  const scope = memberId + ':' + sessionScope;
  let key: CryptoKey | undefined = session.key;
  let tail = Promise.resolve();
  // A beforeunload handler cannot wait for IndexedDB. Remember only the
  // deadlines of rows whose transaction has actually finished.
  const durable = new Map<string,number>();

  function serialize<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    const job = tail.then(work).catch(() => fallback);
    tail = job.then(() => undefined);
    return job;
  }

  function usable() { return key !== undefined && sessionExpiresAt > now(); }

  async function unseal(row: SealedText, activeKey: CryptoKey): Promise<SubmittedText | undefined> {
    try {
      const bytes = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: row.iv, additionalData: associatedData(scope, row) }, activeKey, row.ciphertext,
      );
      const message = submittedText(JSON.parse(decode.decode(bytes)));
      if (message?.clientMessageId === row.id) return message;
    } catch { /* Corrupt or from a different authorized session. */ }
  }

  async function seal(message: SubmittedText, meta: Pick<SealedText, 'id' | 'submittedAt' | 'expiresAt'>, activeKey: CryptoKey) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: associatedData(scope, meta) }, activeKey, encode.encode(JSON.stringify(message)),
    );
    return { id: meta.id, submittedAt: meta.submittedAt, expiresAt: meta.expiresAt, iv, ciphertext };
  }

  const load = (id?: string): Promise<RestoredText[] | undefined> => {
    return serialize(async () => {
      if (!key || !usable()) return;
      const activeKey = key;
      const sealed = await storage.update(scope, bucket => {
        const current = currentTextBucket(bucket, now());
        const records = current && !current.retiredUntil ? current.records : [];
        return { next: current, result: id ? records.filter(row => row.id === id) : records };
      });
      const decoded = await Promise.all(sealed.map(async row => ({ row, message: await unseal(row, activeKey) })));
      if (!usable()) return;
      const restored = await storage.update(scope, bucket => {
        const next = currentTextBucket(bucket, now());
        // A different tab may have confirmed, cancelled or retired a row while it decrypted.
        const present = new Map(next && !next.retiredUntil ? next.records.map(row => [row.id, row]) : []);
        const messages = decoded.sort((a, b) => a.row.submittedAt - b.row.submittedAt).flatMap(({ row, message }) => {
          const latest = present.get(row.id);
          if (!message || !sameCipher(row, latest)) return [];
          const held = latest?.held;
          return [held === 'reply' || held === 'permanent' ? { ...message, held } : message];
        });
        return { next, result: id && present.has(id) && !messages.length ? undefined : messages };
      });
      if (id) durable.delete(id); else durable.clear();
      for (const { clientMessageId } of restored ?? []) {
        const row = sealed.find(entry => entry.id === clientMessageId);
        if (row) durable.set(clientMessageId, row.expiresAt);
      }
      return usable() ? restored : undefined;
    }, undefined);
  };

  return {
    isDurable(id: string) { return usable() && (durable.get(id) ?? 0) > now(); },
    rememberSent(input: SubmittedText, held?: TextHold): Promise<boolean> {
      const message = submittedText(input);
      const submittedAt = now();
      if (!message || !usable()) return Promise.resolve(false);
      return serialize(async () => {
        if (!key || !usable()) return false;
        const meta = { id: message.clientMessageId, submittedAt, expiresAt: Math.min(sessionExpiresAt, submittedAt + TEXT_OUTBOX_MAX_AGE) };
        const sealed = await seal(message, meta, key);
        const committed = await storage.update(scope, bucket => {
          const current = currentTextBucket(bucket, now());
          if (!usable() || current?.retiredUntil || meta.expiresAt <= now() ||
            current?.records.some(row => row.id === meta.id) || (current?.records.length ?? 0) >= TEXT_OUTBOX_MAX_ITEMS) {
            return { next: current, result: false };
          }
          return { next: { records: [...(current?.records ?? []), held ? {...sealed,held} : sealed] }, result: true };
        });
        if (committed) durable.set(meta.id, meta.expiresAt);
        return committed;
      }, false);
    },

    async restore() { return await load() ?? []; },
    async lookup(id: string) {
      const matches = await load(id);
      return matches ? matches[0] ?? null : undefined;
    },

    claim(expected: SubmittedText): Promise<ReplayClaim> {
      return serialize(async () => {
        if (!key || !usable()) return noReplay;
        const activeKey = key;
        const id = expected.clientMessageId;
        const original = await storage.update(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          return { next, result: next?.records.find(row => row.id === id) };
        });
        if (!original || original.held || !sameText(await unseal(original, activeKey), expected)) return noReplay;
        return storage.update<ReplayClaim>(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          const record = next?.records.find(row => row.id === id);
          if (!usable() || !next || next.retiredUntil || !record || !sameCipher(original, record) || record.held) return { next, result: noReplay };
          if (record.nextAutoAt && record.nextAutoAt > now()) return { next, result: { state: 'wait', until: record.nextAutoAt } };
          const until = now() + AUTO_RETRY_INTERVAL;
          const claim = { ...record, nextAutoAt: until };
          return { next: { records: next.records.map(row => row === record ? claim : row) }, result: { state: 'send', until } };
        });
      }, noReplay);
    },

    hold(expected: SubmittedText, held: TextHold): Promise<void> {
      return serialize(async () => {
        if (!key || !usable()) return;
        const id = expected.clientMessageId;
        const original = await storage.update(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          return { next, result: next?.records.find(row => row.id === id) };
        });
        if (!original || !key || !sameText(await unseal(original, key), expected)) return;
        await storage.update(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          const latest = next?.records.find(row => row.id === id);
          if (!usable() || !next || next.retiredUntil || !sameCipher(original, latest)) return { next, result: undefined };
          return { next: { records: next.records.map(row => row === latest ? { ...row, held } : row) }, result: undefined };
        });
      }, undefined);
    },

    rewriteWithoutReply(id: string): Promise<boolean> {
      return serialize(async () => {
        if (!key || !usable()) return false;
        const activeKey = key;
        const record = await storage.update(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          return { next, result: next?.records.find(row => row.id === id && row.held === 'reply') };
        });
        if (!record) return false;
        const original = await unseal(record, activeKey);
        if (!original?.replyToSeq) return false;
        const rewritten = await seal({ ...original, replyToSeq: undefined }, record, activeKey);
        return storage.update(scope, bucket => {
          const next = currentTextBucket(bucket, now());
          const latest = next?.records.find(row => row.id === id);
          if (!usable() || !next || next.retiredUntil || latest?.held !== 'reply' || !sameCipher(record, latest)) {
            return { next, result: false };
          }
          return { next: { records: next.records.map(row => row === latest ? rewritten : row) }, result: true };
        });
      }, false);
    },

    forget(ids: Iterable<string>): Promise<boolean> {
      const forgotten = new Set(ids);
      for (const id of forgotten) durable.delete(id);
      return serialize(() => storage.update(scope, bucket => {
        const current = currentTextBucket(bucket, now());
        if (!current || current.retiredUntil) return { next: current, result: true };
        const records = current.records.filter(row => !forgotten.has(row.id));
        return { next: records.length ? { records } : undefined, result: true };
      }), false);
    },

    retire(): Promise<boolean> {
      key = undefined;
      // Prevent a still-open tab from writing after this session is cleared.
      return serialize(() => retireTextOutboxScope(memberId, sessionScope, sessionExpiresAt, storage, now()), false);
    },
    close() { key = undefined; },
    renew(expiresAt: number) {
      if (Number.isSafeInteger(expiresAt)) sessionExpiresAt = Math.max(sessionExpiresAt, expiresAt);
    },
  };
}

function sameCipher(first: SealedText, second: SealedText | undefined) {
  return !!second && first.iv.length === second.iv.length && first.iv.every((byte, index) => byte === second.iv[index]);
}

export type TextOutbox = NonNullable<ReturnType<typeof createTextOutbox>>;

export async function retireTextOutboxScope(memberId: 'a' | 'b', sessionScope: string, expiresAt: number,
  storage = browserTextOutboxStorage(), now = Date.now()): Promise<boolean> {
  if (!storage) return false;
  try {
    return await storage.update(memberId + ':' + sessionScope, bucket => ({
      next: { records: [], retiredUntil: Math.max(bucket?.retiredUntil ?? 0, expiresAt, now + TEXT_OUTBOX_MAX_AGE) },
      result: true,
    }));
  } catch { return false; }
}

export async function sweepTextOutbox(storage = browserTextOutboxStorage(), now = Date.now()): Promise<void> {
  try { await storage?.sweep(now); } catch { /* Browser storage may be unavailable. */ }
}
