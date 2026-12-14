export type CallPhase = 'ringing' | 'active' | 'ended';
export type CallEndReason = 'answered' | 'declined' | 'missed' | 'canceled' | 'failed';
export type CallRole = 'caller' | 'callee';
export type CallAction = 'accept' | 'reject' | 'hangup' | 'timeout' | 'disconnect';

export type CallTransition = { phase: CallPhase; reason?: CallEndReason };

// Pure state machine for a two-person call. The server persists the result;
// invalid actions return null instead of guessing.
export function transitionCall(phase: CallPhase, role: CallRole, action: CallAction): CallTransition | null {
  if (phase === 'ringing') {
    switch (action) {
      case 'accept': return role === 'callee' ? { phase: 'active' } : null;
      case 'reject': return role === 'callee' ? { phase: 'ended', reason: 'declined' } : null;
      case 'hangup': return role === 'caller' ? { phase: 'ended', reason: 'canceled' } : null;
      case 'timeout': return { phase: 'ended', reason: 'missed' };
      case 'disconnect': return { phase: 'ended', reason: role === 'callee' ? 'missed' : 'canceled' };
    }
  }
  if (phase === 'active') {
    switch (action) {
      case 'hangup': return { phase: 'ended', reason: 'answered' };
      case 'disconnect': return { phase: 'ended', reason: 'failed' };
      case 'accept':
      case 'reject':
      case 'timeout': return null;
    }
  }
  return null;
}

export function callDurationMs(answeredAtMs: number | null, endedAtMs: number): number | null {
  return answeredAtMs === null ? null : Math.max(0, endedAtMs - answeredAtMs);
}
