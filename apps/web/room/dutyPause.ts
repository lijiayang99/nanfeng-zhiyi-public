import type { DutyState } from '../../../packages/contracts/duty.ts';

export type PauseResult = 'unsupported' | 'uncertain' | 'conflict';

export function dutyPause(state: DutyState | undefined) {
  // Older services still return a valid duty profile without pause fields.
  const value = state as (DutyState & { paused?: boolean; pauseRevision?: number }) | undefined;
  return typeof value?.paused === 'boolean' && typeof value.pauseRevision === 'number' &&
    Number.isSafeInteger(value.pauseRevision) && value.pauseRevision >= 0
    ? { paused: value.paused, pauseRevision: value.pauseRevision } : undefined;
}
