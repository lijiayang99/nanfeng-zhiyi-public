import type { CallGuard } from './call-guard.ts';
import { callDurationMs, transitionCall, type CallEndReason } from '../../packages/contracts/calls.ts';
import type { CallMedia } from '../../packages/contracts/chat.ts';
import type { IceServer, ServerEvent, SessionDescription, IceCandidate } from '../../packages/contracts/signaling.ts';
import type { Store } from './store.ts';

type ActiveCall = {
  id: string;
  callerId: string;
  calleeId: string;
  media: CallMedia;
  phase: 'ringing' | 'active';
  startedAt: number;
  answeredAt: number | null;
  timer?: ReturnType<typeof setTimeout>;
};

export type Dispatcher = {
  sendTo(userId: string, event: ServerEvent): void;
  broadcast(event: ServerEvent): void;
  peerOnline(userId: string): boolean;
};

const OTHER_USER: Record<string, string> = { a: 'b', b: 'a' };

// Owns the single active call of the two-person room: signaling state,
// timeouts, disconnects and the one-off timeline entry. No SDP or media is
// persisted; signaling payloads are only relayed to the other browser.
export class Calls {
  private grace = new Map<string, ReturnType<typeof setTimeout>>();
  private active: ActiveCall | null = null;
  readonly iceServers: IceServer[] | (() => IceServer[]);
  readonly ringTimeoutMs: number;
  private readonly guard?: CallGuard;
  private readonly store: Store;
  private readonly dispatch: Dispatcher;

  constructor(store: Store, dispatch: Dispatcher, options: { callGuard?: CallGuard; ringTimeoutMs: number; iceServers: IceServer[] | (() => IceServer[]) }) {
    this.store = store;
    this.guard = options.callGuard;
    this.dispatch = dispatch;
    this.ringTimeoutMs = options.ringTimeoutMs;
    this.iceServers = options.iceServers;
  }

  private role(userId: string, call: ActiveCall): 'caller' | 'callee' | null {
    if (call.callerId === userId) return 'caller';
    if (call.calleeId === userId) return 'callee';
    return null;
  }
  private clearTimer(call: ActiveCall) {
    if (call.timer) { clearTimeout(call.timer); call.timer = undefined; }
  }
  private invalid(userId: string, callId: string, code: 'offline' | 'busy' | 'invalid' = 'invalid') {
    this.dispatch.sendTo(userId, { type: 'call.error', callId, code });
  }

  async invite(userId: string, callId: string, media: CallMedia): Promise<void> {
    if (this.active) return this.invalid(userId, callId, 'busy');
    const calleeId = OTHER_USER[userId];
    if (!calleeId) return this.invalid(userId, callId, 'invalid');
    if (!this.dispatch.peerOnline(calleeId)) return this.invalid(userId, callId, 'offline');
    if (this.guard && !this.guard.acquire()) return this.invalid(userId, callId, 'busy');
    const call: ActiveCall = { id: callId, callerId: userId, calleeId, media, phase: 'ringing', startedAt: Date.now(), answeredAt: null };
    this.active = call;
    call.timer = setTimeout(() => { void this.timeout(call.id); }, this.ringTimeoutMs);
    call.timer.unref?.();
    try {
      await this.store.createCall({ callId, callerId: userId, calleeId, media });
    } catch {
      if (this.active !== call) return;
      this.clearTimer(call);
      this.active = null;
      this.guard?.release();
      return this.invalid(userId, callId, 'invalid');
    }
    if (this.active !== call || call.phase !== 'ringing') return;
    this.dispatch.sendTo(userId, { type: 'call.ringing', callId });
    this.dispatch.sendTo(calleeId, { type: 'call.invite', callId, media, callerId: userId });
  }

  async accept(userId: string, callId: string): Promise<void> {
    const call = this.active;
    if (!call || call.id !== callId) return;
    const role = this.role(userId, call);
    if (!role) return;
    const next = transitionCall(call.phase, role, 'accept');
    if (!next) return;
    this.clearTimer(call);
    call.phase = 'active';
    call.answeredAt = Date.now();
    try { await this.store.markCallActive(callId); } catch { /* the timeline answer is already decided */ }
    if (this.active !== call || call.phase !== 'active') return;
    this.dispatch.broadcast({ type: 'call.accepted', callId, iceServers: typeof this.iceServers === 'function' ? this.iceServers() : this.iceServers });
  }

  async reject(userId: string, callId: string): Promise<void> {
    const call = this.active;
    if (!call || call.id !== callId) return;
    const role = this.role(userId, call);
    if (!role) return;
    const next = transitionCall(call.phase, role, 'reject');
    if (!next?.reason) return;
    await this.finish(call, next.reason);
  }

  async end(userId: string, callId: string): Promise<void> {
    const call = this.active;
    // A late hangup/end after the call already ended is ignored, not answered
    // with an error the UI would show after "call finished".
    if (!call || call.id !== callId) return;
    const role = this.role(userId, call);
    if (!role) return;
    // A callee hanging up while ringing is the same as declining.
    if (role === 'callee' && call.phase === 'ringing') return this.finish(call, 'declined');
    const next = transitionCall(call.phase, role, 'hangup');
    if (!next?.reason) return;
    await this.finish(call, next.reason);
  }

  signal(userId: string, callId: string, description?: SessionDescription, candidate?: IceCandidate): void {
    const call = this.active;
    if (!call || call.id !== callId || call.phase !== 'active') return;
    const role = this.role(userId, call);
    if (!role) return;
    const target = role === 'caller' ? call.calleeId : call.callerId;
    this.dispatch.sendTo(target, { type: 'call.signal', callId, description, candidate });
  }

  async timeout(callId: string): Promise<void> {
    const call = this.active;
    if (!call || call.id !== callId || call.phase !== 'ringing') return;
    await this.finish(call, 'missed');
  }

  // A phone may lose its signaling socket when switching from Wi-Fi to cellular.
  // An unrelated tab signing in cannot silently extend the current call.
  async disconnected(userId: string) {
    const call = this.active;
    if (!call || call.phase !== 'active') return this.disconnect(userId);
    if (this.grace.has(userId)) return;
    const timer = setTimeout(() => {
      if (this.active === call) void this.disconnect(userId);
    }, 35_000);
    timer.unref();
    this.grace.set(userId, timer);
  }
  resume(userId: string, callId: string) {
    const call = this.active;
    if (!call || call.phase !== 'active' || call.id !== callId || !this.role(userId, call)) {
      return this.invalid(userId, callId);
    }
    clearTimeout(this.grace.get(userId));
    this.grace.delete(userId);
    if (this.dispatch.peerOnline(OTHER_USER[userId])) this.dispatch.broadcast({ type: 'call.resumed', callId });
  }
  private clearGrace() {
    for (const timer of this.grace.values()) clearTimeout(timer);
    this.grace.clear();
  }

  async disconnect(userId: string): Promise<void> {
    const call = this.active;
    if (!call) return;
    const role = this.role(userId, call);
    if (!role) return;
    const next = transitionCall(call.phase, role, 'disconnect');
    if (next?.reason) await this.finish(call, next.reason);
  }

  private async finish(call: ActiveCall, reason: CallEndReason): Promise<void> {
    if (this.active !== call) return;
    this.active = null;
    this.clearGrace();
    this.clearTimer(call);
    const durationMs = reason === 'answered' ? callDurationMs(call.answeredAt, Date.now()) : null;
    let result;
    try { result = await this.store.endCall(call.id, reason, durationMs); }
    catch { /* An uncommitted end will be recovered on restart. */ }
    finally { this.guard?.release(); }
    this.dispatch.broadcast({ type: 'call.finished', callId: call.id, outcome: reason });
    if (result?.message) this.dispatch.broadcast({ type: 'message', message: result.message });
  }

  // Server shutdown: stop ringing timers and close the record without pretending
  // the call completed.
  async shutdown(): Promise<void> {
    const call = this.active;
    if (!call) return;
    this.active = null;
    this.clearGrace();
    this.clearTimer(call);
    try { await this.store.endCall(call.id, 'failed'); } catch { /* recovered on restart */ }
    finally { this.guard?.release(); }
  }
}
