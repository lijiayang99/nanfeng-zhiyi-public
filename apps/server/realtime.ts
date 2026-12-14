import type { CallGuard } from './call-guard.ts';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { parseClientEvent, type IceServer, type ServerEvent } from '../../packages/contracts/signaling.ts';
import { Calls, type Dispatcher } from './calls.ts';
import type { Store } from './store.ts';

type Peer = { userId: string; digest: string; expiresAt: number; alive: boolean };
const OTHER_USER: Record<string, string> = { a: 'b', b: 'a' };
const MAX_BUFFERED = 1_000_000;
const SIGNAL_LIMIT = 240;
const SIGNAL_WINDOW_MS = 60_000;

// WebSocket hub for the single room: presence, message push and call signaling.
export class Hub {
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 65_536 });
  private readonly peers = new Map<WebSocket, Peer>();
  private readonly store: Store;
  private readonly calls: Calls;
  onPresence?: (userId: string, online: boolean) => void;
  private heartbeat?: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(store: Store, options: { callGuard?: CallGuard; ringTimeoutMs: number; iceServers: IceServer[] | (() => IceServer[]) }) {
    this.store = store;
    const dispatch: Dispatcher = {
      sendTo: (userId, event) => this.sendTo(userId, event),
      broadcast: event => this.broadcast(event),
      peerOnline: userId => this.online(userId),
    };
    this.calls = new Calls(store, dispatch, options);
    this.heartbeat = setInterval(() => this.ping(), 15_000);
    this.heartbeat.unref?.();
  }

  online(userId: string): boolean {
    for (const peer of this.peers.values()) if (peer.userId === userId) return true;
    return false;
  }
  presenceFor(userId: string): boolean {
    const other = OTHER_USER[userId];
    return other ? this.online(other) : false;
  }
  sendTo(userId: string, event: ServerEvent) {
    const data = JSON.stringify(event);
    for (const [ws, peer] of this.peers) {
      if (peer.userId !== userId) continue;
      if (peer.expiresAt <= Date.now()) { ws.close(1008); continue; }
      if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); continue; }
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }
  broadcast(event: ServerEvent) {
    const data = JSON.stringify(event);
    for (const [ws, peer] of this.peers) {
      if (peer.expiresAt <= Date.now()) { ws.close(1008); continue; }
      if (ws.bufferedAmount > MAX_BUFFERED) { ws.terminate(); continue; }
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  // The HTTP layer has already checked Host, Origin, Cookie and session.
  upgrade(req: IncomingMessage, socket: Socket, head: Buffer, peer: Omit<Peer, 'alive'>,
    onUpgrade: (ws: WebSocket, peer: Omit<Peer, 'alive'>) => void) {
    if (this.closed) { socket.destroy(); return; }
    this.wss.handleUpgrade(req, socket, head, ws => onUpgrade(ws, peer));
  }

  attach(ws: WebSocket, peer: Omit<Peer, 'alive'>) {
    if (this.closed) { ws.close(1001); return; }
    const wasOnline = this.online(peer.userId);
    this.peers.set(ws, { ...peer, alive: true });
    if (!wasOnline) {
      this.onPresence?.(peer.userId, true);
      const other = OTHER_USER[peer.userId];
      if (other && !this.online(other)) this.onPresence?.(other, false);
    }
    ws.on('pong', () => { const entry = this.peers.get(ws); if (entry) entry.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => this.remove(ws, peer.userId));
    ws.on('message', data => this.receive(ws, data));
    this.sendTo(peer.userId, { type: 'presence', peerOnline: this.presenceFor(peer.userId) });
    if (!wasOnline && this.presenceFor(peer.userId)) {
      const other = OTHER_USER[peer.userId];
      if (other) this.sendTo(other, { type: 'presence', peerOnline: true });
    }
  }

  private receive(ws: WebSocket, raw: WebSocket.RawData) {
    if (this.closed) return;
    const peer = this.peers.get(ws);
    if (!peer || ws.readyState !== WebSocket.OPEN) return;
    if (peer.expiresAt <= Date.now()) { ws.close(1008); return; }
    const event = parseClientEvent(raw.toString());
    if (!event) return;
    // Signaling rate limit: the two clients need only a few messages per call.
    const counter = ws as WebSocket & { signals?: number; windowStart?: number };
    const now = Date.now();
    if (!counter.windowStart || now - counter.windowStart > SIGNAL_WINDOW_MS) { counter.windowStart = now; counter.signals = 0; }
    if (++counter.signals! > SIGNAL_LIMIT) { ws.close(1013); return; }
    switch (event.type) {
      case 'call.invite': void this.calls.invite(peer.userId, event.callId, event.media); break;
      case 'call.accept': void this.calls.accept(peer.userId, event.callId); break;
      case 'call.reject': void this.calls.reject(peer.userId, event.callId); break;
      case 'call.resume': this.calls.resume(peer.userId, event.callId); break;
      case 'call.end': void this.calls.end(peer.userId, event.callId); break;
      case 'call.signal': this.calls.signal(peer.userId, event.callId, event.description, event.candidate); break;
    }
  }

  private remove(ws: WebSocket, userId: string) {
    if (!this.peers.delete(ws)) return;
    const other = OTHER_USER[userId];
    if (other && !this.online(userId)) {
      if (!this.closed) this.onPresence?.(userId, false);
      this.sendTo(other, { type: 'presence', peerOnline: false });
      void this.calls.disconnected(userId);
    }
  }

  renewSession(digest: string, expiresAt: number) {
    for (const peer of this.peers.values()) {
      if (peer.digest === digest) peer.expiresAt = expiresAt;
    }
  }

  closeSessions(revoked: ReadonlySet<string>) {
    for (const [ws, peer] of this.peers) {
      if (!revoked.has(peer.digest)) continue;
      if (ws.readyState === WebSocket.OPEN) ws.close(1008);
      else ws.terminate();
    }
  }

  private ping() {
    if (this.closed) return;
    for (const [ws, peer] of this.peers) {
      if (peer.expiresAt <= Date.now()) { ws.close(1008); continue; }
      if (!peer.alive) { ws.terminate(); continue; }
      peer.alive = false;
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    await this.calls.shutdown();
    for (const ws of this.peers.keys()) ws.terminate();
    this.peers.clear();
    this.wss.close();
  }
}
