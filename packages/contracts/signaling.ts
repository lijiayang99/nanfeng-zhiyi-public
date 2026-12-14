import type { CallMedia, CallOutcome, Message } from './chat.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type SessionDescription = { type: 'offer' | 'answer'; sdp: string };
export type IceCandidate = {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  usernameFragment?: string | null;
};
export type IceServer = { urls: string | string[]; username?: string; credential?: string };

export type ClientEvent =
  | { type: 'call.invite'; callId: string; media: CallMedia }
  | { type: 'call.accept'; callId: string }
  | { type: 'call.reject'; callId: string }
  | { type: 'call.resume'; callId: string }
  | { type: 'call.end'; callId: string }
  | { type: 'call.signal'; callId: string; description?: SessionDescription; candidate?: IceCandidate };

export type ServerEvent =
  | {type:'appearance'}
  | { type: 'anniversary'; value: import('./anniversary.ts').Anniversary }
  | { type: 'moments' }
  | { type: 'perspectives' }
  | { type: 'wishes' }
  | { type: 'today' }
  | { type: 'wallpaper' }
  | { type: 'album'; orderVersion?: string; notes?: true }
  | { type: 'duty' }
  | { type: 'call.resumed'; callId: string }
  | { type: 'read'; seqs: number[] }
  | { type: 'recall'; seq: number }
  | { type: 'mail' }
  | { type: 'photoSets' }
  | { type: 'ideas' }
  | { type: 'treasures' }
  | { type: 'favorite'; seq: number; favorite: boolean }
  | { type: 'message'; message: Message }
  | { type: 'presence'; peerOnline: boolean }
  | { type: 'call.ringing'; callId: string }
  | { type: 'call.invite'; callId: string; media: CallMedia; callerId: string }
  | { type: 'call.accepted'; callId: string; iceServers: IceServer[] }
  | { type: 'call.finished'; callId: string; outcome: CallOutcome }
  | { type: 'call.error'; callId: string; code: 'offline' | 'busy' | 'invalid' }
  | { type: 'call.signal'; callId: string; description?: SessionDescription; candidate?: IceCandidate };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function shortString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function parseDescription(value: unknown): SessionDescription | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  if (value.type !== 'offer' && value.type !== 'answer') return undefined;
  if (!shortString(value.sdp, 20_000)) return undefined;
  return { type: value.type, sdp: value.sdp };
}
function parseCandidate(value: unknown): IceCandidate | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return undefined;
  if (!shortString(value.candidate, 2_000)) return undefined;
  const sdpMid = value.sdpMid;
  const sdpMLineIndex = value.sdpMLineIndex;
  if (sdpMid !== null && !shortString(sdpMid, 64)) return undefined;
  if (sdpMLineIndex !== null && sdpMLineIndex !== undefined &&
      (!Number.isInteger(sdpMLineIndex) || (sdpMLineIndex as number) < 0 || (sdpMLineIndex as number) > 255)) return undefined;
  const usernameFragment = value.usernameFragment;
  if (usernameFragment !== undefined && usernameFragment !== null && !shortString(usernameFragment, 256)) return undefined;
  return {
    candidate: value.candidate,
    sdpMid: (sdpMid as string | null) ?? null,
    sdpMLineIndex: (sdpMLineIndex as number | null) ?? null,
    usernameFragment: (usernameFragment as string | null) ?? null,
  };
}

// Anything that is not a well-formed signaling message is rejected instead of
// being forwarded to the other browser.
export function parseClientEvent(raw: string): ClientEvent | null {
  if (raw.length > 65_536) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!isRecord(value) || typeof value.type !== 'string') return null;
  const callId = value.callId;
  if (typeof callId !== 'string' || !UUID.test(callId)) return null;
  switch (value.type) {
    case 'call.invite':
      if (value.media !== 'audio' && value.media !== 'video') return null;
      return { type: 'call.invite', callId, media: value.media };
    case 'call.accept':
    case 'call.reject':
    case 'call.resume':
    case 'call.end':
      return { type: value.type, callId };
    case 'call.signal': {
      const description = parseDescription(value.description);
      const candidate = parseCandidate(value.candidate);
      if (!description && !candidate) return null;
      if (description && candidate) return null;
      return { type: 'call.signal', callId, description, candidate };
    }
    default: return null;
  }
}
