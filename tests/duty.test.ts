import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { isOnDuty, mayEnqueue, mayPublish } from '../packages/contracts/duty.ts';
import type { DutySnapshot } from '../packages/contracts/duty.ts';

const state: DutySnapshot = { active: true, expiresAtMs: 2000, dutyVersion: 3 };
const trigger = { origin: 'human', policy: 'allow-ai' } as const;
const job = { dutyVersion: 3 };

test('only a real, opted-in message triggers a reply', () => {
  deepEqual([
    mayEnqueue(state, trigger, 1999),
    mayEnqueue(state, { ...trigger, policy: 'human-only' }, 1999),
    mayEnqueue(state, { ...trigger, origin: 'ai' }, 1999),
    mayEnqueue(state, { ...trigger, origin: 'system' }, 1999),
  ], [true, false, false, false]);
});

test('untimed duty persists; a legacy deadline is exclusive', () => {
  equal(isOnDuty({ ...state, active: false }, 1999), false);
  equal(isOnDuty(state, 2000), false);
  equal(isOnDuty({ ...state, expiresAtMs: null }, 2000), true);
});

test('a reply in flight cannot outlive its duty version', () => {
  equal(mayPublish(state, job, 1999), true);
  equal(mayPublish(state, job, 2000), false);
  equal(mayPublish({ ...state, active: false }, job, 1999), false);
  equal(mayPublish({ ...state, dutyVersion: 4 }, job, 1999), false);
});
