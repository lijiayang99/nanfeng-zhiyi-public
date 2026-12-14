import { createTranscriptions, type Transcribe } from './transcription.ts';
import { createTranscriptionRoute } from './routes/transcription.ts';
import {videoRoutes,type DeliveryOptions} from './video/send.ts';
import {collectVideos} from './video/promote.ts';
import {playback,isVideoRead,type AuthorizePlayback} from './video/playback.ts';
import type { CallGuard } from './call-guard.ts';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Socket } from 'node:net';
import type { IceServer } from '../../packages/contracts/signaling.ts';
import { DutyTimers } from './duty.ts';
import type { MediaStore } from './media.ts';
import { Hub } from './realtime.ts';
import { createAttachmentRoutes, pictureDecoder } from './routes/attachments.ts';
import { createAlbumRoutes } from './routes/album.ts';
import { createDutyRoutes } from './routes/duty.ts';
import { createMailRoutes } from './routes/mail.ts';
import { createMessageRoutes } from './routes/messages.ts';
import { createMomentsRoutes } from './routes/moments.ts';
import { createWishesRoutes } from './routes/wishes.ts';
import { createTodayRoutes } from './routes/today.ts';
import { createWallpaperRoutes } from './routes/wallpaper.ts';
import { createProfileRoutes } from './routes/profile.ts';
import { createSessionRoutes, tokenOf } from './routes/session.ts';
import { json, RequestError, type AuthenticatedRequest } from './routes/shared.ts';
import { tokenDigest, type Store } from './store.ts';

export type Assets = ReadonlyMap<string, { body: Buffer; contentType: string }>;
export type HttpsOptions = { port: number; cert: Buffer; key: Buffer; hosts?: string[] };
export type ChatOptions = {
  transcribe?: Transcribe;
  delivery?:DeliveryOptions;
  videoAccess?: AuthorizePlayback;
  cloud?: { host: string };
  callGuard?: CallGuard;
  offlineGraceMs?: number;
  port?: number; ringTimeoutMs?: number; iceServers?: IceServer[] | (() => IceServer[]); https?: HttpsOptions };

export async function startChat(store: Store, media: MediaStore, assets: Assets, options: ChatOptions = {}) {
  if (options.cloud && !options.https) throw new Error('Cloud requires HTTPS');
  await media.init();
  const hub = new Hub(store, { callGuard: options.callGuard, ringTimeoutMs: options.ringTimeoutMs ?? 30_000, iceServers: options.iceServers ?? [] });
  const timers = new DutyTimers(store, hub);
  const graceMs = options.offlineGraceMs ?? 3 * 60_000;
  hub.onPresence = (id, online) => timers.presence(id, online, graceMs);
  for (const row of await store.dutyDeadlines()) timers.reset(row.id, row.expires_at.getTime());
  for (const id of ['a', 'b']) hub.onPresence(id, false);
  const upgrades = new Map<Socket, string>();
  const allowedHosts = new Set<string>();
  const allowedOrigins = new Set<string>();
  let policy = "default-src 'none'; manifest-src 'self'; worker-src 'self'; script-src 'self'; style-src 'self'";
  let closing = false;

  // The loopback HTTP origin serves desktop/local tests; the optional HTTPS
  // listener serves phones on the local network. Both are exact-match allowlists
  // so a DNS-rebinding or cross-site request cannot reach the room.
  function allow(scheme: 'http' | 'https', host: string) {
    const value = `${scheme}://${host}`;
    if (allowedOrigins.has(value)) return;
    allowedOrigins.add(value);
    allowedHosts.add(host);
  }
  function refreshPolicy() {
    const sockets = [...allowedOrigins].map(value => value.replace(/^http/, 'ws'));
    policy = `default-src 'none'; manifest-src 'self'; worker-src 'self'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' blob:; media-src 'self' blob:; connect-src 'self' ${sockets.join(' ')}; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
  }

  const transcriptions = createTranscriptions(store, media, options.transcribe);
  const clips=playback(media.root,options.videoAccess??store.videoAccess);
  const send=options.delivery?videoRoutes(store,hub,media.root,options.delivery):undefined;
  function disconnect(digests: string[]) {
    const revoked = new Set(digests);
    for (const [socket, pending] of upgrades) if (revoked.has(pending)) socket.destroy();
    transcriptions.revoke(revoked);
    send?.logout(revoked);
    clips.logout(revoked);
    hub.closeSessions(revoked);
  }

  const sessions = createSessionRoutes(store, hub, Boolean(options.cloud), disconnect, !!send, transcriptions.enabled);
  const decodePhoto = pictureDecoder();
  const authenticatedRoutes = [
    sessions.authenticated,
    createTranscriptionRoute(transcriptions),
    clips.route,
    ...(send?[send.route]:[]),
    createProfileRoutes(store,hub),
    createMailRoutes(store,hub),
    createMomentsRoutes(store, hub, timers),
    createWishesRoutes(store, hub),
    createTodayRoutes(store, hub),
    createWallpaperRoutes(store,hub,media),
    createDutyRoutes(store, hub, timers, graceMs),
    createMessageRoutes(store, hub, timers, media,clips.revoke,async()=>{
      try{await collectVideos(store,media.root);}catch{ /* Retain the durable retry record. */ }
    }, transcriptions.recall),
    createAttachmentRoutes(store, media, decodePhoto),
    createAlbumRoutes(store, media, hub, decodePhoto),
  ];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', policy);
    if (!allowedHosts.has(req.headers.host ?? '') || !req.url?.startsWith('/') || req.url.startsWith('//')) throw new RequestError(403, 'invalid_host');
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    const method = req.method;
    if (!pathname.startsWith('/api/')) {
      const asset = method === 'GET' || method === 'HEAD' ? assets.get(pathname) : undefined;
      if (!asset) throw new RequestError(404, 'not_found');
      const icon = !pathname.startsWith('/assets/') && asset.contentType === 'image/png';
      res.writeHead(200, {
        'Content-Type': asset.contentType, 'Content-Length': asset.body.length,
        'Cache-Control': icon ? 'public, max-age=3600' : 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : asset.body);
      return;
    }
    const requestOrigin = req.headers.origin;
    const clipHead=method==='HEAD' && isVideoRead(pathname);
    if (((method !== 'GET'&&!clipHead) || requestOrigin !== undefined) && (!requestOrigin || !allowedOrigins.has(requestOrigin))) {
      throw new RequestError(403, 'invalid_origin');
    }
    if (pathname === '/api/session' && method === 'POST') {
      await sessions.loginRequest(req, res);
      return;
    }
    const token = tokenOf(req);
    if (!token) throw new RequestError(401, 'unauthorized');
    const digest = tokenDigest(token);
    const session = await store.session(digest);
    // A sleeping tab can outlive a cookie change in a different tab.
    // The optional hint only restricts an authenticated session.
    const expected = req.headers['x-nf-member'];
    if (!session || (expected !== undefined && expected !== session.id)) throw new RequestError(401, 'unauthorized');

    const request: AuthenticatedRequest = { req, res, url, pathname, method, token, digest, session };
    for (const route of authenticatedRoutes) {
      if (await route(request)) return;
    }
    throw new RequestError(404, 'not_found');
  }

  const work = new Set<Promise<void>>();
  let responding = 0;
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    ++responding;
    res.once('close', () => { --responding; });
    const task = handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      if (error instanceof RequestError) json(res, error.status, { error: error.code });
      else { console.error('R2 request failed'); json(res, 500, { error: 'internal_error' }); }
    });
    work.add(task);
    void task.then(() => work.delete(task), () => work.delete(task));
  };
  const onUpgrade = async (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const deny = (status: string) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.on('error', () => socket.destroy());
    if (req.url !== '/ws' || !allowedHosts.has(req.headers.host ?? '') ||
        !allowedOrigins.has(req.headers.origin ?? '') || closing) return deny('403 Forbidden');
    const token = tokenOf(req);
    if (!token) return deny('401 Unauthorized');
    const digest = tokenDigest(token);
    upgrades.set(socket, digest);
    try {
      const session = await store.session(digest);
      if (socket.destroyed || closing) return;
      const protocol = req.headers['sec-websocket-protocol'];
      if (!session || (protocol !== undefined && protocol !== 'nf-member-' + session.id)) return deny('401 Unauthorized');
      hub.upgrade(req, socket, head,
        { userId: session.id, digest, expiresAt: session.expiresAt.getTime() },
        (ws, peer) => hub.attach(ws, peer));
    } catch { socket.destroy(); }
    finally { upgrades.delete(socket); }
  };

  const httpServer = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, onRequest);
  httpServer.on('upgrade', onUpgrade);
  let httpsServer: Server | undefined;
  if (options.https) {
    httpsServer = createHttpsServer(
      { cert: options.https.cert, key: options.https.key, requestTimeout: 30_000, headersTimeout: 10_000 },
      onRequest,
    );
    httpsServer.on('upgrade', onUpgrade);
  }
  if (!options.cloud) {
    await listen(httpServer, options.port ?? 0, '127.0.0.1');
    allow('http', `127.0.0.1:${portOf(httpServer)}`);
    allow('http', `localhost:${portOf(httpServer)}`);
  }
  let httpsPort: number | undefined;
  if (httpsServer && options.https) {
    await listen(httpsServer, options.https.port, '0.0.0.0');
    httpsPort = portOf(httpsServer);
    const hosts = options.cloud ? [options.cloud.host] : ['127.0.0.1', 'localhost', ...(options.https.hosts ?? [])];
    for (const host of hosts) {
      if (httpsPort === 443) allow('https', host);
      allow('https', `${host}:${httpsPort}`);
    }
  }
  refreshPolicy();
  const origin = [...allowedOrigins][0];
  return {
    origin,
    stopVideo:(id:string)=>clips.revoke(id),
    httpsOrigin: [...allowedOrigins].find(item => item.startsWith('https:')),
    httpsPort,
    async close() {
      closing = true;
      const cleaned=send?.close();
      transcriptions.close();
      clips.close();
      timers.close();
      for (const socket of upgrades.keys()) socket.destroy();
      await hub.shutdown();
      const idle = () => responding === 0 && !work.size;
      await Promise.all([httpServer.listening ? shutdownServer(httpServer, idle) : undefined,
        httpsServer ? shutdownServer(httpsServer, idle) : undefined]);
      // A client disconnect can precede a database commit or file flush.
      await Promise.allSettled(work);
      await cleaned;
    },
  };
}

function listen(server: Server, port: number, host: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
}
function portOf(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  return address.port;
}
async function shutdownServer(server: Server, idle: () => boolean) {
  // Browsers can leave speculative TCP connections without HTTP headers.
  // Allow real requests to drain first, leaving time for database shutdown
  // before systemd's 40s deadline. Upgraded sockets are closed by Hub.
  await new Promise<void>(resolve => {
    const drain = setInterval(() => { if (idle()) server.closeAllConnections(); }, 500);
    drain.unref();
    const deadline = setTimeout(() => server.closeAllConnections(), 25_000);
    deadline.unref();
    server.close(() => { clearInterval(drain); clearTimeout(deadline); resolve(); });
  });
}
