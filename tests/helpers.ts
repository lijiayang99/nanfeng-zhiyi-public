import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { startChat, type Assets, type ChatOptions } from '../apps/server/http.ts';
import type { Generate } from '../apps/server/lamp.ts';
import { MediaStore } from '../apps/server/media.ts';
import { openStore } from '../apps/server/store.ts';
import type { ServerEvent } from '../packages/contracts/signaling.ts';

export type Account = { login: string; password: string };
export type CallOptions = {
  cookie?: string; method?: string; input?: unknown; raw?: Buffer; contentType?: string; origin?: string;
};

export async function boot(options: { transcribe?: ChatOptions['transcribe']; delivery?:ChatOptions['delivery']; now?: () => number; ringTimeoutMs?: number; offlineGraceMs?: number; assets?: Assets; generate?: Generate } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-test-'));
  const dbPath = join(dir, 'db');
  const mediaRoot = join(dir, 'media');
  let store = await openStore(dbPath, options.now ?? Date.now, options.generate);
  const media = new MediaStore(mediaRoot);
  const accounts = await store.seedDemo();
  let app = await startChat(store, media, options.assets ?? new Map(), { port: 0, transcribe: options.transcribe, delivery:options.delivery, offlineGraceMs: options.offlineGraceMs, ringTimeoutMs: options.ringTimeoutMs });
  const origin = app.origin;

  async function restart(options2: { ringTimeoutMs?: number; beforeOpen?: () => Promise<void> } = {}) {
    await app.close();
    await store.close();
    await options2.beforeOpen?.();
    store = await openStore(dbPath, options.now ?? Date.now, options.generate);
    const media2 = new MediaStore(mediaRoot);
    app = await startChat(store, media2, options.assets ?? new Map(), { port: Number(new URL(origin).port), transcribe: options.transcribe, delivery:options.delivery, offlineGraceMs: options.offlineGraceMs, ringTimeoutMs: options2.ringTimeoutMs ?? options.ringTimeoutMs });
    return app;
  }

  async function call(path: string, options3: CallOptions = {}) {
    const headers: Record<string, string> = { Origin: options3.origin ?? origin };
    if (options3.cookie) headers.Cookie = options3.cookie;
    let body: BodyInit | undefined;
    if (options3.raw !== undefined) {
      body = options3.raw as unknown as BodyInit;
      headers['Content-Type'] = options3.contentType ?? 'application/octet-stream';
    } else if (options3.input !== undefined) {
      body = JSON.stringify(options3.input);
      headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(`${origin}/api/${path}`, { method: options3.method, headers, body });
    const type = response.headers.get('content-type') ?? '';
    const parsed: unknown = type.includes('application/json') ? await response.json() : Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: parsed, headers: response.headers };
  }

  async function login(account: Account): Promise<string> {
    const response = await fetch(`${origin}/api/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(account),
    });
    if (response.status !== 200) throw new Error(`login failed: ${response.status}`);
    return response.headers.getSetCookie()[0].split(';')[0];
  }

  function connect(cookie: string) {
    const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/ws`, { headers: { Origin: origin, Cookie: cookie } });
    const queue: ServerEvent[] = [];
    const waiting: Array<{ match(event: ServerEvent): boolean; resolve(event: ServerEvent): void; timer: ReturnType<typeof setTimeout> }> = [];
    ws.on('message', data => {
      const event = JSON.parse(data.toString()) as ServerEvent;
      const index = waiting.findIndex(waiter => waiter.match(event));
      if (index >= 0) { const [waiter] = waiting.splice(index, 1); clearTimeout(waiter.timer); waiter.resolve(event); }
      else queue.push(event);
    });
    return {
      ws,
      async open() { if (ws.readyState === WebSocket.OPEN) return; await once(ws, 'open'); },
      send(event: unknown) { ws.send(JSON.stringify(event)); },
      next(match: (event: ServerEvent) => boolean = () => true, timeoutMs = 5000): Promise<ServerEvent> {
        const index = queue.findIndex(match);
        if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
        return new Promise((resolve, reject) => {
          const waiter = {
            match,
            resolve,
            timer: setTimeout(() => {
              const at = waiting.indexOf(waiter);
              if (at >= 0) waiting.splice(at, 1);
              reject(new Error(`timed out waiting for event; queued=${JSON.stringify(queue)}`));
            }, timeoutMs),
          };
          waiting.push(waiter);
        });
      },
      async close() { ws.close(); await once(ws, 'close'); },
    };
  }

  async function cleanup() {
    await app.close().catch(() => undefined);
    await store.close().catch(() => undefined);
    await rm(dir, { recursive: true });
  }

  return { dir, dbPath, mediaRoot, store: () => store, media, accounts, origin, call, login, connect, restart, cleanup };
}

// One 20ms silent Opus packet. Build EBML elements in memory, without a
// microphone, a checked-in recording or a command line encoder.
function element(hex: string, ...chunks: Buffer[]) {
  const value = Buffer.concat(chunks);
  if (value.length >= 127) throw new Error('fixture element too large');
  return Buffer.concat([Buffer.from(hex,'hex'),Buffer.from([0x80 + value.length]),value]);
}
const bytes = (hex:string) => Buffer.from(hex,'hex');
const header = element('1a45dfa3',element('4282',Buffer.from('webm')));
const info = element('1549a966',element('2ad7b1',bytes('0f4240')),
  element('4d80',Buffer.from('test')),element('5741',Buffer.from('test')));
const audio = element('ae',element('d7',bytes('01')),element('73c5',bytes('01')),element('83',bytes('02')),
  element('86',Buffer.from('A_OPUS')),element('63a2',Buffer.from('OpusHead'),bytes('0101000080bb0000000000')),
  element('e1',element('b5',bytes('473b8000')),element('9f',bytes('01'))));
const video = element('ae',element('d7',bytes('02')),element('83',bytes('01')),element('86',Buffer.from('V_VP8')));
const block = element('a3',bytes('81000080f8fffe'));
export function sampleWebm(extraVideo = false) {
  const tracks = element('1654ae6b',audio,...(extraVideo ? [video] : []));
  return Buffer.concat([header, bytes('1853806701ffffffffffffff'),info,tracks,
    bytes('1f43b675ff'),element('e7',bytes('00')),block]);
}
