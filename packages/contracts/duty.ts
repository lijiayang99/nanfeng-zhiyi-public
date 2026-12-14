export const MAX_DUTY_NOTE = 200;
export type DutyMode = 'off' | 'hour' | 'always';
export type DutyPerson = { active: boolean; expiresAtMs: number | null };
export type LampProfile = { revision: number; nickname: string; learning: boolean };
export type DutyState = {
  paused: boolean; pauseRevision: number;
  profile: LampProfile; count: number; style: string; cloud?: boolean; note?: string; me: DutyPerson; peer: DutyPerson };

// Pure rules for AI duty. Authorize membership before calling these rules.
export type DutySnapshot = Readonly<{
  active: boolean;
  expiresAtMs: number | null;
  dutyVersion: number;
}>;

export type Trigger = Readonly<{
  origin: 'human' | 'ai' | 'system';
  policy: 'allow-ai' | 'human-only';
}>;

export type JobVersion = Readonly<{
  dutyVersion: number;
}>;

export function isOnDuty(state: DutySnapshot, nowMs: number): boolean {
  return state.active &&
    (state.expiresAtMs === null || nowMs < state.expiresAtMs);
}

export function mayEnqueue(state: DutySnapshot, trigger: Trigger, nowMs: number): boolean {
  return trigger.origin === 'human' && trigger.policy === 'allow-ai' && isOnDuty(state, nowMs);
}

// The caller must read current state under lock and publish in the same transaction.
export function mayPublish(state: DutySnapshot, job: JobVersion, nowMs: number): boolean {
  return isOnDuty(state, nowMs) && state.dutyVersion === job.dutyVersion;
}
