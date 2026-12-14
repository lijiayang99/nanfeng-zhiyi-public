import type { Message } from './chat.ts';

export type IdeaChange = { marked:boolean; ideaRevision:number };
export type IdeaState = IdeaChange & { seq:number };
export type Idea = IdeaState & Pick<Message,'createdAt'|'speakerId'|'origin'|'bodyType'|'body'>;
export type IdeaPage = { items:Idea[]; more:boolean };

export function validIdeaChange(value:unknown):value is IdeaChange {
  if (!value || typeof value!=='object' || Object.keys(value).length!==2) return false;
  const {marked,ideaRevision:n}=value as Partial<IdeaChange>;
  return typeof marked==='boolean' && typeof n==='number' && Number.isInteger(n) && n>=0 && n<=2147483647;
}
