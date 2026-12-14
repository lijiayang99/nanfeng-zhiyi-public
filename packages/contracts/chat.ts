import { validDate } from './anniversary.ts';

export type Person = { id: string; name: string };
export type Look = { theme: 'peach' | 'leaf' | 'night'; faces: Record<string, number>; large: boolean };
export type Room = { me: Person; peer: Person; peerOnline: boolean; textScope?: string; videoScope?:string; transcriptionScope?: string; look?: Look };
export function validLook(value: unknown): value is Look {
  if (!value || typeof value !== 'object') return false;
  const { theme, faces, large } = value as Look;
  return Object.keys(value).length === 3 && ['peach','leaf','night'].includes(theme) &&
    typeof large === 'boolean' && !!faces && typeof faces === 'object' &&
    Object.keys(faces).length === 2 && [faces.a,faces.b].every(i => [0,1,2,3].includes(i));
}

export type AttachmentKind = 'image' | 'audio';
export type Attachment = {
  id: string;
  kind: AttachmentKind;
  mime: string;
  bytes: number;
  width: number | null;
  height: number | null;
};

export type MessageOrigin = 'human' | 'ai' | 'system';
export type MessageBodyType = 'text' | 'image' | 'audio' | 'call';
export type CallMedia = 'audio' | 'video';
export type CallOutcome = 'answered' | 'declined' | 'missed' | 'canceled' | 'failed';

export type CallBody = {
  callId: string;
  media: CallMedia;
  outcome: CallOutcome;
  durationMs: number | null;
};

export type ReplyPolicy = 'allow-ai' | 'human-only';
export type HistoryFilter = 'search' | 'images' | 'favorites';
export type HistorySearch = {
  date?: string;
  fromTime?: string;
  toTime?: string;
  speakerId?: string;
  bodyType?: MessageBodyType;
};

export function historyDate(value: string) {
  if (!/^\d{4}(-\d{2}){0,2}$/.test(value)) return null;
  const start = value.length === 4 ? value + '-01-01' : value.length === 7 ? value + '-01' : value;
  if (!validDate(start)) return null;
  const period = value.length === 4 ? '1 year' : value.length === 7 ? '1 month' : '1 day';
  return { start, period };
}

export function validHistoryTime(value: string) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export type Message = {
  clip?: {id:string;width:number;height:number;durationMs:number;hasAudio:boolean};
  seq: number;
  speakerId: string;
  clientMessageId: string;
  origin: MessageOrigin;
  bodyType: MessageBodyType;
  body: string | null;
  attachment: Attachment | null;
  createdAt: string;
  replyPolicy?: ReplyPolicy;
  // At most one level, even for chains of replies.
  replyTo?: Message | null;
  favorite?: boolean;
  recalled?: boolean;
  readByPeer?: boolean;
};

export type MessagePage = { messages: Message[]; more: boolean };
export type RoomEvent = { type: 'message'; message: Message };

export const PAGE_SIZE = 50;
export const MAX_TEXT_LENGTH = 2000;
export const CLIENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseCallBody(body: string | null): CallBody | null {
  if (!body) return null;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== 'object') return null;
    const { callId, media, outcome, durationMs } = value as Record<string, unknown>;
    if (typeof callId !== 'string' || (media !== 'audio' && media !== 'video')) return null;
    if (!['answered', 'declined', 'missed', 'canceled', 'failed'].includes(outcome as string)) return null;
    if (durationMs !== null && (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0)) return null;
    return { callId, media, outcome: outcome as CallOutcome, durationMs: durationMs as number | null };
  } catch { return null; }
}

// Only advance the live cursor through a contiguous sequence. Older history is separate.
export function advanceCursor(cursor: number, messages: ReadonlyMap<number, Message>): number {
  while (messages.has(cursor + 1)) cursor++;
  return cursor;
}

// Keep the original sequence number, author and timestamp for history and references.
export function withdrawn(message: Message): Message {
  const {clip: _clip,...rest}=message;
  return { ...rest, recalled: true, readByPeer: false, bodyType: 'text', body: null, attachment: null,
    favorite: false, replyTo: null, replyPolicy: 'human-only' };
}

export function mergeMessages(into: Map<number, Message>, messages: readonly Message[]) {
  for (const message of messages) {
    // Room broadcasts contain no private per-user flags.
    if (into.get(message.seq)?.recalled) continue;
    const previous = into.get(message.seq);
    const next = message.favorite === undefined && previous?.favorite !== undefined
      ? { ...message, favorite: previous.favorite } : message;
    // A delayed POST response can arrive after the other phone has already read it.
    into.set(message.seq, previous?.readByPeer && !next.recalled ? { ...next, readByPeer: true } : next);
  }
}
