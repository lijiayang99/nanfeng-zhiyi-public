import {useEffectEvent, useLayoutEffect, useRef, useState} from 'react';
import {PAGE_SIZE, type Room} from '../../../packages/contracts/chat.ts';
import type {Idea, IdeaPage, IdeaState} from '../../../packages/contracts/ideas.ts';
import {ApiError, request} from '../api.ts';
import {Icon} from '../art.tsx';
import {localHistoryStamp} from './LibraryAlbum.tsx';
import type {useMailPrivacy} from './MailPrivacyBoundary.tsx';
import './ideas.css';

const path='me/ideas';
const privacy='只在我的账号里标记，不会发给对方、开发者或小灯。登录同一身份的人可以查看。';
type Access={online:boolean; revision:number; expired():void};

// Unmount private content synchronously when the room shields a returning tab.
// No pending decision or fetched marker is reused after a new identity check.
export type IdeaIdentity=ReturnType<typeof useMailPrivacy>;
export function IdeaCheck({identity,cancel}:{identity:IdeaIdentity;cancel?():void}){
  return <section aria-label="建议身份核对" data-keep-open="true">
    <p className="hint" role="status">{identity.failed?'暂时无法核对身份，建议已隐藏。':'正在核对身份…'}</p>
    {identity.failed && <button className="option" onClick={identity.retry}>重新核对身份</button>}
    {cancel && <button className="option" onClick={cancel}>取消</button>}
  </section>;
}

function valid(value:IdeaState,seq:number) {
  return value?.seq===seq && Number.isInteger(value.ideaRevision) && value.ideaRevision>=0 &&
    value.marked===(value.ideaRevision%2===1);
}

// An event invalidates the read, never the pending write. Even after a missing
// response we only check the current value and require a new user decision.
export function IdeaDecision({seq,quote,online,revision,expired,cancel,removeRevision,refresh}:Access & {
  seq:number; quote?:string; cancel():void; removeRevision?:number; refresh?():void;
}){
  const [state,setState]=useState<IdeaState>();
  const [armed,setArmed]=useState<IdeaState>();
  const [attempt,setAttempt]=useState(0);
  const firstRevision=useRef(removeRevision);
  const wrote=useRef(false);
  const [saving,setSaving]=useState(false);
  const [issue,setIssue]=useState('');
  const write=useRef<AbortController|null>(null);
  const url=path+'/'+seq;
  const reloadList=useEffectEvent(()=>refresh?.());
  useLayoutEffect(()=>()=>write.current?.abort(),[]);
  useLayoutEffect(()=>{
    setState(undefined);
    setIssue('');
    if (!online || saving) return;
    const read=new AbortController();
    void request<IdeaState>(url,{signal:read.signal}).then(result=>{
      if (read.signal.aborted) return;
      if (!valid(result,seq)) throw Error();
      if (removeRevision!==undefined && result.ideaRevision!==removeRevision) return reloadList();
      firstRevision.current??=result.ideaRevision;
      setState(result);
    }).catch(error=>{
      if (read.signal.aborted) return;
      if (error instanceof ApiError && error.status===401) return expired();
      if (removeRevision!==undefined && error instanceof ApiError && error.status===404) return reloadList();
      setIssue(error instanceof ApiError && error.status===404?'原消息已不可用。':'暂时无法核对标记。');
    });
    return ()=>read.abort();
  },[seq,url,online,revision,saving,attempt,expired,removeRevision]);

  // Each GET creates a new object bound to this seq, revision and mark.
  // A second tap at the old menu coordinates must not accept the new decision.
  useLayoutEffect(()=>{
    setArmed(undefined);
    if (!online || !state || saving) return;
    const timer=window.setTimeout(()=>setArmed(state),750);
    return ()=>window.clearTimeout(timer);
  },[state,online,saving]);

  async function save(){
    if (!state || state!==armed || saving || !online || write.current) return;
    const controller=write.current=new AbortController();
    wrote.current=true;
    setSaving(true);
    try {
      await request(url,{method:'PUT',signal:controller.signal,
        body:JSON.stringify({marked:!state.marked,ideaRevision:state.ideaRevision})});
    } catch (error) {
      if (!controller.signal.aborted && error instanceof ApiError && error.status===401) return expired();
    } finally {
      if (!controller.signal.aborted) {
        write.current=null;
        setAttempt(n=>n+1);
        setSaving(false);
      }
    }
  }
  const checked=wrote.current || (!!state && firstRevision.current!==state.ideaRevision);
  return <div className="idea-decision" data-keep-open="true">
    {online && state && quote && <blockquote>{quote}</blockquote>}
    <p role="status">{!online?'重新连接后会核对标记。':saving?'正在保存…':issue || (!state?'正在核对…':
      checked?(state.marked?'当前已标为改进建议。':'当前未标为改进建议。'):
      state.marked?'撤销这条建议标记？原消息、收藏和珍藏不变。':privacy)}</p>
    <div className="durations">
      <button className="option" disabled={saving} onClick={cancel}>{checked?'知道了':'取消'}</button>
      {online && issue && <button className="option" onClick={()=>setAttempt(n=>n+1)}>重新核对</button>}
      {online && state && !checked && !saving && <button className="primary" disabled={state!==armed} onClick={()=>void save()}>
        {state.marked?'确认撤销标记':'确认标记'}
      </button>}
    </div>
  </div>;
}

export type IdeaSession={cursors?:number[]; target?:number};
type Props=Access & {room:Room; session:IdeaSession; recalled:ReadonlySet<number>; locate(seq:number):void};
function excerpt(item:Idea){
  return item.bodyType==='text'?item.body:({audio:'语音消息',image:'图片消息',call:'通话记录'})[item.bodyType];
}
export function Ideas({identity,...props}:Props & {identity:IdeaIdentity}){
  return identity.verified?<IdeaList {...props}/>:<IdeaCheck identity={identity}/>;
}
function IdeaList({room,session,online,expired,revision,recalled,locate}:Props){
  const [cursors,setCursors]=useState(session.cursors??[]);
  const [page,setPage]=useState<IdeaPage>();
  const [failed,setFailed]=useState(false);
  const [retry,setRetry]=useState(0);
  const [remove,setRemove]=useState<number>();
  const target=useRef<HTMLButtonElement>(null);
  const before=cursors.at(-1);
  useLayoutEffect(()=>{
    setRemove(undefined);
    setPage(undefined);
    setFailed(false);
    if (!online) return;
    const read=new AbortController();
    void request<IdeaPage>(path+(before?'?before_seq='+before:''),{signal:read.signal}).then(result=>{
      if (read.signal.aborted) return;
      if (!Array.isArray(result.items) || (result.more && result.items.length!==PAGE_SIZE) ||
          result.items.some(item=>!item.marked || !valid(item,item.seq))) throw Error();
      if (!result.items.length && before) { setCursors(c=>c.slice(0,-1)); return; }
      setPage(result);
    }).catch(error=>{
      if (read.signal.aborted) return;
      if (error instanceof ApiError && error.status===401) return expired();
      setFailed(true);
    });
    return ()=>read.abort();
  },[before,online,revision,retry,expired]);
  useLayoutEffect(()=>{
    if (!page) return;
    session.cursors=cursors;
    if (session.target!==undefined) {
      target.current?.focus({preventScroll:true});
      target.current?.scrollIntoView({block:'center'});
      delete session.target;
    }
  },[page,cursors,session]);
  const items=page?.items.filter(item=>!recalled.has(item.seq))??[];
  return <div className="ideas">
    <p className="hint">{privacy}</p>
    {online && items.map(item=><article className="idea-entry" key={item.seq}>
      <button className="idea-link" ref={session.target===item.seq?target:undefined}
        onClick={event=>{session.target=item.seq;event.currentTarget.blur();locate(item.seq);}}>
        <small>{item.speakerId===room.me.id?'我':room.peer.name}{item.origin==='ai'?'的小灯':''} · <time dateTime={item.createdAt}>{localHistoryStamp(item.createdAt)}</time></small>
        <span>{excerpt(item)}</span>
        <small>定位原消息 <Icon name="right" size={14}/></small>
      </button>
      {remove===item.seq?<IdeaDecision seq={item.seq} online={online} expired={expired} revision={revision}
        removeRevision={item.ideaRevision} cancel={()=>setRemove(undefined)} refresh={()=>setRetry(n=>n+1)}/>:
        <button className="idea-undo" onClick={()=>setRemove(item.seq)}>撤销标记</button>}
    </article>)}
    {!online?<p className="hint">重新连接后会重新核对建议。</p>:failed?
      <button className="option" onClick={()=>setRetry(n=>n+1)}>加载失败，点击重试</button>:
      !page?<p className="hint">正在读取…</p>:<>
        {!items.length && <div className="blank"><Icon name="flag" size={35}/><p>在消息操作里选择「改进建议」，确认后会出现在这里。</p></div>}
        <div className="durations">
          {before && <button className="option" onClick={()=>setCursors(c=>c.slice(0,-1))}>上一页</button>}
          {page.more && <button className="option" onClick={()=>setCursors(c=>[...c,page.items.at(-1)!.seq])}>下一页</button>}
        </div>
      </>}
  </div>;
}
