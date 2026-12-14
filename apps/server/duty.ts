import { describeVoice, type Voice } from './lamp.ts';
import type { Transaction } from '@electric-sql/pglite';
import { isOnDuty, mayEnqueue, type DutyMode, type DutyPerson, type DutySnapshot, type DutyState,
  type JobVersion, type Trigger } from '../../packages/contracts/duty.ts';
import type { Store } from './store.ts';
import type { Hub } from './realtime.ts';

export type DutyUpdate = { mode: DutyMode; note?: string; pauseRevision?: number };
export type ReplyJob = JobVersion & { owner: string; trigger: number };
export type DutyVersion = { id: string; dutyVersion: number };
type Row = {
  lamp_paused: boolean; pause_revision: number;
  id: string; note: string; active: boolean; expires_at: Date | null;
  duty_version: number; nickname: string; learning: boolean; voice: Voice;
};

// All mutations share the room_sequence lock with human and AI messages.
export async function dutyView(db: Pick<Transaction, 'query'>, user: string, now: number) {
  const { rows } = await db.query<Row>(`SELECT d.*, r.lamp_paused, r.pause_revision
    FROM duty_states d CROSS JOIN room_sequence r WHERE r.room = 1 ORDER BY d.id`);
  const self = rows.find(row => row.id === user)!;
  const other = rows.find(row => row.id !== user)!;
  const snapshot = (row: Row): DutySnapshot => ({
    active: !row.lamp_paused && row.active, expiresAtMs: row.expires_at?.getTime() ?? null,
    dutyVersion: row.duty_version,
  });
  const person = (row: Row): DutyPerson => {
    const status = snapshot(row);
    const active = isOnDuty(status, now);
    return { active, expiresAtMs: active ? status.expiresAtMs : null };
  };
  const state: DutyState = {
    paused: self.lamp_paused, pauseRevision: self.pause_revision,
    profile: { revision: self.duty_version, nickname: self.nickname, learning: self.learning }, count: self.voice.count,
    style: describeVoice(self.voice), note: self.note, me: person(self), peer: person(other) };
  return { state, self: snapshot(self), other: snapshot(other), peerId: other.id };
}

export async function updateDuty(tx: Transaction, id: string, change: DutyUpdate, now: number) {
  const active = change.mode !== 'off';
  if (active && !(await tx.query(
    'SELECT 1 FROM room_sequence WHERE NOT lamp_paused AND pause_revision=$1', [change.pauseRevision ?? 0])).rows.length)
    return { error: 'duty_paused' } as const;
  const deadline = change.mode === 'hour' ? new Date(now + 3_600_000) : null;
  await tx.query(`UPDATE duty_states SET active = $2, expires_at = $3, duty_version = duty_version + 1,
    note = COALESCE($4, note) WHERE id = $1`, [id, active, deadline, change.note ?? null]);
  return (await dutyView(tx, id, now)).state;
}

// Caller holds the room lock. Promote even a legacy one-hour lamp to
// untimed duty, without invalidating replies from an already active lamp.
export async function startOfflineDuty(tx: Transaction, id: string, now: number) {
  const { rows } = await tx.query(`UPDATE duty_states SET active = true, expires_at = NULL,
    duty_version = duty_version + CASE WHEN active AND expires_at > $2 THEN 0 ELSE 1 END
    WHERE id = $1 AND EXISTS (SELECT 1 FROM room_sequence WHERE NOT lamp_paused)
      AND (NOT active OR expires_at IS NOT NULL) RETURNING id`, [id, new Date(now)]);
  return rows.length > 0;
}

export async function onHumanMessage(tx: Transaction, id: string, seq: number, policy: Trigger['policy'],
  now: number) {
  const peerId = id === 'a' ? 'b' : 'a';
  const { other } = await dutyView(tx, id, now);
  const job: ReplyJob | undefined = mayEnqueue(other, { origin: 'human', policy }, now)
    ? { owner: peerId, trigger: seq, dutyVersion: other.dutyVersion }
    : undefined;
  return { job };
}

// Owner-defined fallback for attachments, unavailable models and timeouts.
export function localReply(note?: string) {
  return note || '小灯亮着，留言已收到。等本人回来再聊吧。';
}

// Duty settings persist. A restart deliberately discards unfinished replies.
// Timers are an optimization: the transactional version check is authoritative even if a timer already fired.
export class DutyTimers {
  private offline = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  private returning = new Map<string, ReturnType<typeof setTimeout>>();
  private triggers = new Map<string, ReplyJob>();
  private pending = new Map<string, AbortController>();
  private jobs = new Map<string, ReturnType<typeof setTimeout>>();
  private deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private store: Store;
  private hub: Hub;
  private closed = false;

  constructor(store: Store, hub: Hub) {
    this.store = store;
    this.hub = hub;
  }

  // Hub emits online only on the first socket and offline on the last one.
  presence(id: string, online: boolean, delayMs: number) {
    if (this.closed) return;
    clearTimeout(this.returning.get(id));
    this.returning.delete(id);
    if (online) {
      clearTimeout(this.offline.get(id)?.timer);
      this.offline.delete(id);
      this.reset(id); // Abort queued and in-flight AI work immediately.
      void this.store.backOnline(id).then(changed => {
        if (changed && !this.closed) this.hub.broadcast({type:'duty'});
      }).catch(() => {
        // A storage error must not disconnect an active chat or call.
        if (!this.closed && this.hub.online(id)) {
          const retry = setTimeout(() => this.presence(id, true, delayMs), 3000);
          this.returning.set(id, retry);
        }
      });
      return;
    }
    if (this.offline.has(id)) return;
    const entry: { timer?: ReturnType<typeof setTimeout> } = {};
    this.offline.set(id, entry);
    const current = (): boolean => !this.closed && this.offline.get(id) === entry && !this.hub.online(id);
    const arm = (ms: number) => {
      entry.timer = setTimeout(check, ms);
      entry.timer.unref();
    };
    let since: number | undefined;
    const check = async () => {
      if (!current()) return;
      try {
        since ??= await this.store.offlineSince(id);
        if (!current()) return;
        if (since === undefined) { this.offline.delete(id); return; }
        const remaining = since + delayMs - Date.now();
        if (remaining > 0) return arm(remaining);
        if (await this.store.startOffline(id, current) && current()) this.started(id);
      } catch {
        if (current()) arm(5000);
      }
    };
    void check();
  }

  // An offline timer may have fired during the pause. Recheck the original
  // disconnect time, without resetting the three-minute grace period.
  roomChanged(paused: boolean, delayMs: number) {
    for (const id of ['a', 'b']) {
      this.reset(id);
      if (paused || this.closed || this.hub.online(id)) continue;
      clearTimeout(this.offline.get(id)?.timer);
      this.offline.delete(id);
      this.presence(id, false, delayMs);
    }
  }

  private started(id: string) {
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
    if (!this.closed) this.hub.broadcast({ type: 'duty' });
  }

  // Cancel only the job for the recalled text, preserving duty and newer replies.
  cancelTrigger(seq: number) {
    for (const [owner, job] of this.triggers) {
      if (job.trigger === seq) this.cancelReply(owner);
    }
  }

  cancelStale(versions: readonly DutyVersion[]) {
    for (const { id, dutyVersion } of versions) {
      const job = this.triggers.get(id);
      if (job && job.dutyVersion < dutyVersion) this.cancelReply(id);
    }
  }

  private cancelReply(id: string) {
    this.triggers.delete(id);
    this.pending.get(id)?.abort();
    this.pending.delete(id);
    clearTimeout(this.jobs.get(id));
    this.jobs.delete(id);
  }

  schedule(job: ReplyJob) {
    const previous = this.triggers.get(job.owner);
    if (this.closed || this.returning.has(job.owner) || (previous && previous.trigger >= job.trigger)) return;
    // A short burst deserves just one acknowledgement, quoting its last eligible message.
    this.cancelReply(job.owner);
    this.triggers.set(job.owner, job);
    const timer = setTimeout(async () => {
      this.jobs.delete(job.owner);
      const run = new AbortController();
      this.pending.set(job.owner, run);
      try {
        const message = await this.store.publishReply(job, run.signal);
        if (message && !this.closed) this.hub.broadcast({ type: 'message', message });
      } catch { /* Never log private messages or block human chat. */ }
      finally {
        if (this.pending.get(job.owner) === run) this.pending.delete(job.owner);
        if (this.triggers.get(job.owner) === job) this.triggers.delete(job.owner);
      }
    }, 1_500);
    timer.unref();
    this.jobs.set(job.owner, timer);
  }

  reset(id: string, expiresAtMs: number | null = null) {
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
    this.cancelReply(id);
    if (this.closed || expiresAtMs === null) return;
    const timer = setTimeout(() => {
      this.reset(id);
      this.hub.broadcast({ type: 'duty' });
    }, Math.max(0, expiresAtMs - Date.now()));
    timer.unref();
    this.deadlines.set(id, timer);
  }

  close() {
    this.closed = true;
    for (const entry of this.offline.values()) clearTimeout(entry.timer);
    this.offline.clear();
    for (const timer of this.returning.values()) clearTimeout(timer);
    this.returning.clear();
    this.reset('a');
    this.reset('b');
  }
}
