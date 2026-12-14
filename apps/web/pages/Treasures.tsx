import {useEffect, useEffectEvent, useLayoutEffect, useRef, useState} from 'react';
import {PAGE_SIZE, type Room} from '../../../packages/contracts/chat.ts';
import type {Treasure, TreasurePage, TreasureState} from '../../../packages/contracts/treasures.ts';
import {ApiError, request} from '../api.ts';
import {Icon} from '../art.tsx';
import {localHistoryStamp} from './LibraryAlbum.tsx';
import './treasures.css';

type Access = { meId:string; online:boolean; expired():void };
const mine=(entry:TreasureState,meId:string)=>entry.sharedBy.some(id=>id===meId);
const url='room/treasures';
function valid(value:TreasureState,seq:number) {
  return value?.seq===seq && Number.isInteger(value.treasureRevision) && value.treasureRevision>=0 &&
    Array.isArray(value.sharedBy) && value.sharedBy.every(id=>id==='a'||id==='b');
}

export function TreasureDecision({seq,meId,online,expired,share,cancel,done,revision,removalRevision}:Access & {
  seq:number; revision:number; removalRevision?:number; share:boolean; cancel():void; done():void;
}) {
  const [state,setState]=useState<TreasureState>();
  const [issue,setIssue]=useState('');
  const expected=useRef<number>(undefined);
  const finish=useEffectEvent(done);
  const [saving,setSaving]=useState(false);
  const write=useRef<AbortController>(null);
  const path=url+'/'+seq;
  // A PUT receipt can precede a newer change on another device. Only a
  // current read of that exact member revision may announce success.
  useLayoutEffect(()=>{
    if (!online || saving || issue) return;
    const read=new AbortController();
    setState(undefined);
    void request<TreasureState>(path,{signal:read.signal}).then(result=>{
      if (!valid(result,seq)) throw Error();
      if (read.signal.aborted) return;
      const committed=expected.current;
      expected.current=undefined;
      if (result.treasureRevision===committed && mine(result,meId)===share) return finish();
      // Never carry a removal confirmation over to a newer share.
      if (!share && result.treasureRevision!==removalRevision) return finish();
      setState(result);
    }).catch(error=>{
      if (read.signal.aborted) return;
      if (error instanceof ApiError && error.status===401) return expired();
      setIssue('暂时查不到这条消息的分享状态。');
    });
    return ()=>read.abort();
  },[online,path,seq,revision,meId,share,removalRevision,saving,issue,expired]);
  useLayoutEffect(()=>()=>write.current?.abort(),[]);
  async function save() {
    if (!state || write.current || !online || mine(state,meId)===share) return;
    const controller=new AbortController();
    write.current=controller;
    setSaving(true);
    setState(undefined);
    const {treasureRevision}=state;
    try {
      const result=await request<TreasureState>(path,{method:'PUT',signal:controller.signal,
        body:JSON.stringify({shared:share,treasureRevision})});
      if (!valid(result,seq) || result.treasureRevision!==treasureRevision+1 || mine(result,meId)!==share)
        throw Error();
      if (!controller.signal.aborted) expected.current=result.treasureRevision;
    } catch(error) {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status===401) return expired();
      setIssue(error instanceof ApiError && error.status===409 ?
        '这条消息的分享状态变了，请先核对。' : '还未确认结果，请先核对。');
    } finally {
      write.current=null;
      if (!controller.signal.aborted) setSaving(false);
    }
  }
  const settled=state && mine(state,meId)===share;
  return <div className="treasure-decision" data-keep-open="true">
    <p role="status">{!online?'重新连接后才能核对共同珍藏。':issue || (saving?'正在保存…':!state?'正在核对…':
      settled ? share?'你已分享过这条消息。':'你的分享已移出。' :
      share?'分享后，两个人都能在「我们 → 共同珍藏」中看到这条消息和分享人。不会改变或公开你的个人收藏。':
      state.sharedBy.length>1?'移出你的分享后，对方分享的这一份仍保留。原消息和个人收藏不变。':
      '这条消息将从共同珍藏移出。原消息和个人收藏不变。')}</p>
    <div className="durations">
      <button className="option" disabled={saving} onClick={cancel}>{settled?'知道了':'取消'}</button>
      {online && issue && <button className="option" onClick={()=>setIssue('')}>重新核对</button>}
      {online && state && !settled && <button className="primary" disabled={saving} onClick={()=>void save()}>
        {share?'确认分享':'确认移出'}
      </button>}
    </div>
  </div>;
}

// Navigation retains only a cursor depth and focus target, never message text.
export type TreasureSession = {depth?:number; target?:number};
type Loaded = TreasurePage & {revision:number; depth:number};
type Props = {room:Room; session:TreasureSession; online:boolean; expired():void; revision:number; recalled:ReadonlySet<number>; locate(seq:number):void};

function excerpt(item:Treasure) {
  if (item.bodyType==='text') return item.body;
  return ({audio:'语音消息',image:'图片消息',call:'通话记录'})[item.bodyType];
}

export function Treasures({room,session,online,expired,revision,recalled,locate}:Props) {
  const [page,setPage]=useState<Loaded>();
  const previous=useRef<Loaded>(undefined);
  const target=useRef<HTMLButtonElement>(null);
  const [depth,setDepth]=useState(session.depth??1);
  const [retry,setRetry]=useState(0);
  const [failed,setFailed]=useState(false);
  const [loading,setLoading]=useState(true);
  const [remove,setRemove]=useState<number>();
  const meId=room.me.id;
  useLayoutEffect(()=>{
    if (!page || page.revision!==revision) return;
    session.depth=page.depth;
    if (session.target!==undefined) {
      target.current?.focus({preventScroll:true});
      target.current?.scrollIntoView({block:'center'});
      delete session.target;
    }
  },[page,session,revision]);
  useEffect(()=>{
    const controller=new AbortController();
    setLoading(true);
    setFailed(false);
    setRemove(undefined);
    if (!online) { previous.current=undefined;setPage(undefined);return; }
    async function load(){
      const last=previous.current;
      const append=last?.revision===revision && last.more && last.depth+1===depth;
      const items:Treasure[]=append?[...last.items]:[];
      // Read the same number of pages after a reconnect or another device's change.
      for (let i=append?last.depth:0;i<depth;i++){
        const before=items.at(-1)?.seq;
        const result=await request<TreasurePage>(url+(before?'?before_seq='+before:''),{signal:controller.signal});
        if (controller.signal.aborted) return;
        if (!Array.isArray(result.items) || (result.more && result.items.length!==PAGE_SIZE)) throw Error();
        items.push(...result.items);
        if (!result.more || i===depth-1) {
          previous.current={items,more:result.more,revision,depth:i+1};
          setPage(previous.current);
          setLoading(false);
          return;
        }
      }
    }
    void load().catch(error=>{
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status===401) return expired();
      previous.current=undefined;
      setPage(undefined);
      setLoading(false);
      setFailed(true);
    });
    return ()=>controller.abort();
  },[online,expired,revision,depth,retry]);
  const items=page?.revision===revision ? page.items.filter(item=>!recalled.has(item.seq)) : [];
  return <div className="treasures">
    <p className="hint">两个人主动分享的消息。个人收藏仍只有自己可见。</p>
    {online && items.map(item=>{
      const own=mine(item,meId);
      const sender=item.speakerId===meId?'我':room.peer.name;
      return <article key={item.seq} className="treasure-entry">
        <button className="treasure-link" ref={session.target===item.seq?target:undefined}
          onClick={()=>{session.target=item.seq;locate(item.seq);}}>
          <small>{sender}{item.origin==='ai'?'的小灯':''} · <time dateTime={item.createdAt}>{localHistoryStamp(item.createdAt)}</time></small>
          <span>{excerpt(item)}</span>
          <small>定位原消息 <Icon name="right" size={14}/></small>
        </button>
        <footer>
          <small>{item.sharedBy.length===2?'两个人都分享了':(own?'我':room.peer.name)+'分享的'}</small>
          {own && remove!==item.seq && <button disabled={loading} onClick={()=>setRemove(item.seq)}>移出我的分享</button>}
        </footer>
        {own && remove===item.seq && <TreasureDecision seq={item.seq} meId={meId} share={false} online={online}
          revision={revision} removalRevision={item.treasureRevision}
          expired={expired} cancel={()=>setRemove(undefined)} done={()=>setRetry(n=>n+1)}/>}
      </article>;
    })}
    {!online?<p className="hint">重新连接后会重新核对共同珍藏。</p>:failed?
      <button className="option" onClick={()=>setRetry(n=>n+1)}>加载失败，点击重试</button>:
      loading?<p className="hint">正在读取…</p>:page?.more?
      <button className="option" onClick={()=>setDepth(n=>n+1)}>加载更多</button>:
      !items.length && <div className="blank"><Icon name="heart" size={35}/><p>点聊天消息的操作菜单，选择「共同珍藏」后确认分享。</p></div>}
  </div>;
}
