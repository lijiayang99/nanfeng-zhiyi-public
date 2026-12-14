import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {Message,MessagePage,Room} from '../../../packages/contracts/chat.ts';
import {request} from '../api.ts';
import {attachmentUrl,summary} from '../messages.tsx';
import {localHistoryStamp} from './LibraryAlbum.tsx';
import { ShortVideoBubble } from '../room/ShortVideo.tsx';

type Window = { rows:Message[]; older:boolean; newer:boolean; target:number };
// A read-only window never merges disjoint messages into the live cursor.
export function HistoryWindow({seq,room,recalled,open,loadClip,playClip,openClip,onExit}:{
  seq:number; room:Room; recalled:ReadonlySet<number>; open(image:{src:string;seq:number}):void;
  loadClip:boolean; playClip:boolean; openClip(message:Message):void; onExit():void;
}) {
  const [target,go]=useState(seq);
  const [retry,again]=useState(0);
  const [view,setView]=useState<Window>();
  const [failed,fail]=useState(false);
  const mark=useRef<HTMLElement>(null);
  useEffect(()=>{
    const abort=new AbortController();
    const get=(query:string)=>request<MessagePage>('room/messages?'+query,{signal:abort.signal});
    fail(false);
    Promise.all([get('before_seq='+target),get('after_seq='+(target-1))])
      .then(([a,b])=>{
        if(abort.signal.aborted)return;
        if(b.messages[0]?.seq!==target)throw Error();
        setView({rows:[...a.messages,...b.messages],older:a.more,newer:b.more,target});
      }).catch(()=>{if(!abort.signal.aborted)fail(true);});
    return ()=>abort.abort();
  },[target,retry]);
  useLayoutEffect(()=>{mark.current?.scrollIntoView({block:'center'});},[view]);
  if(failed)return <button className="option" onClick={()=>again(n=>n+1)}>未能读取，重试</button>;
  if(view?.target!==target)return <p className="hint">正在寻找当时的对话…</p>;
  return <div className="history-window">
    {view.older&&<button className="option" onClick={()=>go(view.rows[0].seq)}>更早一段</button>}
    {view.rows.map(m=><article key={m.seq} ref={m.seq===target?mark:undefined} aria-current={m.seq===target?'true':undefined}>
      <small>{m.speakerId===room.me.id?'我':room.peer.name}{m.origin==='ai'?' · AI':''}　{localHistoryStamp(m.createdAt)}</small>
      {recalled.has(m.seq)||m.recalled?<p>消息已撤回</p>:m.clip?
        <ShortVideoBubble clip={m.clip} canLoad={loadClip} canPlay={playClip} onPlay={() => openClip(m)} onExit={onExit}/>:
        m.attachment?.kind==='image'?
        <button onClick={()=>open({seq:m.seq,src:attachmentUrl(m.attachment!)})}>
          <img loading="lazy" width={90} height={90} src={attachmentUrl(m.attachment)} alt="查看历史照片"/>
        </button>:m.attachment?.kind==='audio'?<audio preload="none" controls src={attachmentUrl(m.attachment)}/>:<p>{summary(m)}</p>}
    </article>)}
    {view.newer&&<button className="option" onClick={()=>go(view.rows.at(-1)!.seq+1)}>更晚一段</button>}
  </div>;
}
