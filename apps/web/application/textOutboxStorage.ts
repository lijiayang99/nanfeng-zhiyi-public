export type TextHold = 'reply' | 'permanent';

export type SealedText = {
  id: string;
  submittedAt: number;
  expiresAt: number;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
  held?: TextHold;
  nextAutoAt?: number;
};

export type TextBucket = { records: SealedText[]; retiredUntil?: number };
type Edit<T> = (bucket: TextBucket | undefined) => { next: TextBucket | undefined; result: T };

// A read and its edit must commit in one transaction, including across tabs.
export type TextOutboxStorage = {
  update<T>(scope: string, edit: Edit<T>): Promise<T>;
  sweep(now: number): Promise<void>;
};

const storeName = 'sessions';

export function currentTextBucket(bucket: TextBucket | undefined, now: number): TextBucket | undefined {
  if (!bucket || !Array.isArray(bucket.records)) return;
  if (bucket.retiredUntil && bucket.retiredUntil > now) return bucket;
  const records = bucket.records.filter(record => record && Number.isSafeInteger(record.expiresAt) && record.expiresAt > now);
  if (!records.length) return;
  return records.length === bucket.records.length && !bucket.retiredUntil ? bucket : { records };
}

export function browserTextOutboxStorage(): TextOutboxStorage | undefined {
  let factory: IDBFactory;
  try { factory = globalThis.indexedDB; } catch { return; }
  if (!factory) return;

  async function write<T>(edit: (store: IDBObjectStore, done: (result: T) => void) => void): Promise<T> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('nanfeng-text-outbox', 1);
      let blocked = false;
      request.onupgradeneeded = () => { request.result.createObjectStore(storeName); };
      request.onblocked = () => { blocked = true; reject(new Error('outbox_storage_blocked')); };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, 'readwrite');
        let result: T;
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error ?? new Error('outbox_storage_aborted'));
        edit(transaction.objectStore(storeName), value => { result = value; });
      });
    } finally { db.close(); }
  }

  return {
    update<T>(scope: string, edit: Edit<T>) {
      return write<T>((store, done) => {
        const request = store.get(scope);
        request.onsuccess = () => {
          const before = request.result as TextBucket | undefined;
          const { next, result } = edit(before);
          if (next !== before) {
            if (next) store.put(next, scope);
            else store.delete(scope);
          }
          done(result);
        };
      });
    },
    sweep(now) {
      return write<void>((store, done) => {
        const request = store.openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { done(); return; }
          const before = cursor.value as TextBucket;
          const next = currentTextBucket(before, now);
          if (!next) cursor.delete();
          else if (next !== before) cursor.update(next);
          cursor.continue();
        };
      });
    },
  };
}
