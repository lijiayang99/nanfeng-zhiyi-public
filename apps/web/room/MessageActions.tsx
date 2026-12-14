import {useState} from 'react';
import {IdeaCheck, IdeaDecision, type IdeaIdentity} from '../pages/Ideas.tsx';
import {TreasureDecision} from '../pages/Treasures.tsx';
import type { Message } from '../../../packages/contracts/chat.ts';
import { Icon } from '../art.tsx';
import { TranscribeVoice } from './TranscribeVoice.tsx';

type MessageActionsProps = {
  message?: Message;
  transcriptionScope?: string;
  online:boolean;
  ideaRevision:number;
  ideaIdentity:IdeaIdentity;
  treasureRevision:number;
  expired():void;
  shared():void;
  label(message: Message): string;
  meId: string;
  confirmRecall: boolean;
  recalling: boolean;
  onConfirmRecall(confirm: boolean): void;
  onRecall(message: Message, edit?:boolean): void;
  onReply(message: Message): void;
  onFavorite(message: Message): void;
  onMemory(message: Message): void;
  onCopy(message: Message): void;
};

export function MessageActions({ online, expired, shared, ideaIdentity, ideaRevision, treasureRevision, message, transcriptionScope, label, meId, confirmRecall, recalling, onConfirmRecall,
  onRecall, onReply, onFavorite, onMemory, onCopy }: MessageActionsProps) {
  const [idea,setIdea]=useState(false);
  const [sharing,setSharing]=useState(false);
  if (!message) return null;
  if(idea && !ideaIdentity.verified)return <IdeaCheck identity={ideaIdentity} cancel={()=>setIdea(false)}/>;
  if(idea)return <div className="recall-confirm">
    <h3>改进建议</h3>
    <IdeaDecision quote={label(message)} seq={message.seq} revision={ideaRevision} online={online} expired={expired} cancel={()=>setIdea(false)}/>
  </div>;
  if(sharing)return <div className="recall-confirm">
    <h3>加入共同珍藏？</h3>
    <blockquote>{label(message)}</blockquote>
    <TreasureDecision revision={treasureRevision} seq={message.seq} meId={meId} share online={online} expired={expired}
      cancel={()=>setSharing(false)} done={shared}/>
  </div>;
  if (confirmRecall) return <div className="recall-confirm">
    <h3>撤回这条消息？</h3>
    <p>双方都会看到撤回提示。普通撤回不会留下可编辑副本。</p>
    {message.origin==='human'&&message.bodyType==='text'&&!message.clip&&message.speakerId===meId&&
      <button className="option" disabled={recalling} onClick={()=>onRecall(message,true)}>撤回并重新编辑</button>}
    <div className="durations">
      <button className="option" disabled={recalling} onClick={() => onConfirmRecall(false)}>取消</button>
      <button className="primary" disabled={recalling} onClick={() => onRecall(message)}>{recalling ? '正在撤回…' : '确认撤回'}</button>
    </div>
  </div>;
  return <div className="actions-list">
    <blockquote>{label(message)}</blockquote>
    {transcriptionScope && !message.recalled && message.bodyType==='audio' && message.attachment?.kind==='audio' &&
      <TranscribeVoice key={message.seq} seq={message.seq} scope={transcriptionScope} exit={expired}/>}
    <button onClick={() => onReply(message)}><Icon name="reply" />引用回复</button>
    <button onClick={() => onFavorite(message)}><Icon name="star" solid={message.favorite} />{message.favorite ? '取消收藏' : '收藏'}</button>
    <button onClick={()=>setSharing(true)}><Icon name="heart"/>共同珍藏</button>
    <button onClick={()=>onMemory(message)}><Icon name="book"/>写进回忆</button>
    <button onClick={()=>setIdea(true)}><Icon name="flag"/>改进建议</button>
    {message.bodyType === 'text' && !message.clip && <button onClick={() => onCopy(message)}><Icon name="copy" />复制文字</button>}
    {message.speakerId === meId && message.origin !== 'system' && message.bodyType !== 'call' &&
      <button className="recall-action" onClick={() => onConfirmRecall(true)}><Icon name="recall" />撤回</button>}
  </div>;
}
