import type { Message } from './chat.ts';

export type TreasureMember = 'a' | 'b';
export type TreasureChange = { shared:boolean; treasureRevision:number };
export type TreasureState = { seq:number; sharedBy:TreasureMember[]; treasureRevision:number };
export type Treasure = TreasureState & Pick<Message,'createdAt'|'speakerId'|'origin'|'bodyType'|'body'>;
export type TreasurePage = { items:Treasure[]; more:boolean };

export function validTreasureChange(value: unknown): value is TreasureChange {
  if (!value || typeof value !== 'object' || Object.keys(value).length!==2) return false;
  const {shared,treasureRevision:n} = value as Partial<TreasureChange>;
  return typeof shared==='boolean' && typeof n==='number' && Number.isInteger(n) && n>=0 && n<=2147483647;
}
