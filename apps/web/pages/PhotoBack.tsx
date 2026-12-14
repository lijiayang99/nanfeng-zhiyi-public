import {type RefObject, useLayoutEffect, useEffect, useRef, useState} from 'react';
import type {Room} from '../../../packages/contracts/chat.ts';
import {ALBUM_NOTE_LIMIT, type AlbumBack, type AlbumNote} from '../../../packages/contracts/album.ts';
import {ApiError, request} from '../api.ts';
import {Icon} from '../art.tsx';
import './photo-back.css';

export type PhotoBackProps = {
  id:string; room:Room; revision:number; removed?:boolean;
  register:RefObject<null|(()=>boolean)>; leave():void; close():void; exit():void;
};

export function PhotoBack({id,room,revision,removed,register,leave,close,exit}:PhotoBackProps) {
  const mine = room.me.id==='a'?'a':'b';
  const peer = mine==='a'?'b':'a';
  const [detail,setDetail]=useState<AlbumBack>();
  const [draft,setDraft]=useState<AlbumNote>();
  const [submitted,setSubmitted]=useState<AlbumNote>();
  const [reload,setReload]=useState(0);
  const [saving,setSaving]=useState(false);
  const [clear,setClear]=useState(false);
  const [unavailable,setUnavailable]=useState(false);
  const [discard,setDiscard]=useState(false);
  const version=useRef(0);
  const pending=useRef(false);
  const url='room/album/'+id+'/back';
  const note=detail?.notes[mine];
  const text=draft?.text??note?.text??'';
  const dirty=draft!==undefined && draft.text.trim()!==note?.text;
  const conflict=dirty && draft.revision!==note?.revision;
  const confirmed=submitted && note?.revision===submitted.revision+1 && note.text===submitted.text;
  const decision=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    register.current=()=>{
      if(pending.current && !removed)return false;
      if(!dirty && unavailable){close();return false;}
      if(!dirty)return true;
      setDiscard(true);
      return false;
    };
    const warn=(event:BeforeUnloadEvent)=>{ event.preventDefault();event.returnValue=true; };
    if(dirty)window.addEventListener('beforeunload',warn);
    return ()=>{register.current=null;window.removeEventListener('beforeunload',warn);};
  },[register,dirty,removed,unavailable,close]);
  useLayoutEffect(()=>{
    if(discard&&dirty)decision.current?.scrollIntoView({block:'center'});
  },[discard,dirty]);
  // A confirmed removal cancels access even when an older story still shows the photo.
  useLayoutEffect(()=>{
    if(!removed)return;
    if(!dirty || !draft.text.trim()) { close(); return; }
    setDetail(undefined);
    setSubmitted(undefined);
  },[removed,dirty,draft,close]);

  function accept(next:AlbumBack) {
    if(next?.photo?.id!==id){setUnavailable(true);return;}
    setDetail(next);
    setUnavailable(false);
    setDraft(prev=>prev?.text.trim()===next.notes[mine].text ? undefined : prev);
  }
  useEffect(()=>{
    if(removed)return;
    const controller=new AbortController();
    const current=++version.current;
    void request<AlbumBack>(url,{signal:controller.signal}).then(next=>{
      if(current===version.current)accept(next);
    }).catch(error=>{
      if(current!==version.current||controller.signal.aborted)return;
      if(error instanceof ApiError && error.status===401)return exit();
      setUnavailable(true);
    });
    return ()=>{++version.current;controller.abort();};
  },[url,mine,revision,reload,exit,removed]);

  async function save(){
    if(!draft||pending.current||conflict||unavailable||removed)return;
    if(!text.trim()&&note?.text&&!clear){setClear(true);return}
    const input={text:text.trim(),revision:draft.revision};
    setClear(false);
    pending.current=true;setSaving(true);setSubmitted(input);
    const current=++version.current;
    try{
      const result=await request<AlbumBack>(url,{method:'PUT',body:JSON.stringify(input)});
      // A late response must not dismiss a conflict or replace newer data.
      if(version.current===current)accept(result);
    }catch(error){
      if(error instanceof ApiError && error.status===401)return exit();
      if(version.current===current && error instanceof ApiError && error.status===404)setUnavailable(true);
    }finally{
      setReload(n=>n+1);pending.current=false;setSaving(false);
    }
  }

  if(removed||unavailable)return <section className="photo-back" aria-label="照片背面">
    <h2>照片背面</h2>
    <p role="status">{removed?'照片已移出相册，双方的注记已清除。':'暂时看不到这张照片的背面。'}</p>
    {dirty&&draft.text.trim()&&<label>我的草稿，可先复制留存
      <textarea readOnly rows={4} value={draft.text} onFocus={e=>e.currentTarget.select()}/>
    </label>}
    {!removed&&<button className="option" onClick={()=>setReload(n=>n+1)}>重新读取</button>}
    <button className="option" disabled={saving&&!removed} onClick={close}>
      {dirty&&draft.text.trim()?'舍弃草稿并关闭':'关闭大图'}
    </button>
  </section>;

  return <section className="photo-back" aria-label="照片背面">
    <header>
      <button className="round" onClick={leave} aria-label="翻回照片"><Icon name="back"/></button>
      <h2>照片背面</h2>
      <Icon name="heart" size={20}/>
    </header>
    {discard&&dirty&&<div role="status" ref={decision}>
      <p>这段文字还没保存。</p>
      <button className="option" onClick={()=>setDiscard(false)}>继续写</button>
      <button className="option" disabled={saving} onClick={()=>{register.current=null;leave()}}>舍弃草稿并翻回</button>
    </div>}
    {!detail&&<p>正在翻到背面…</p>}
    {detail&&<>
      <div className="photo-stamp">
        <img src={'/api/room/album/'+id} alt="相册原图"/>
        <div><p>{detail.photo.uploaderId===mine?'我':room.peer.name}放进相册</p>
          <time>{new Date(detail.photo.createdAt).toLocaleDateString('zh-CN',{year:'numeric',month:'long',day:'numeric',timeZone:'Asia/Shanghai'})}</time></div>
      </div>
      <article><h3>{room.peer.name}写下的</h3>
        <p>{detail.notes[peer].text||'这里给 TA 留着。'}</p></article>
      <label>我记得那天…
        <textarea rows={4} value={text} disabled={saving} placeholder="写下镜头外的小事" onChange={e=>{
          setSubmitted(undefined);setClear(false);setDiscard(false);
          setDraft({text:e.target.value,revision:draft?.revision??detail.notes[mine].revision});
        }}/>
      </label>
      <small>保存后，我们两个人都能看到。{text.length} / {ALBUM_NOTE_LIMIT}</small>
      {confirmed&&<p role="status">{submitted.text?'已收在照片背面。':'已清除我的文字。'}</p>}
      {submitted&&!saving&&!confirmed&&!conflict&&dirty&&<p role="status">还没收到保存确认，请核对后再试。</p>}
      {conflict&&<article><h3>我在另一台设备保存的内容</h3><p>{note?.text||'已清除'}</p>
        <button className="option" disabled={saving} onClick={()=>{setDraft(undefined);setClear(false);setSubmitted(undefined)}}>使用已保存内容</button>
        <button className="option" disabled={saving} onClick={()=>{setDraft({...draft,revision:detail.notes[mine].revision});setClear(false);setSubmitted(undefined)}}>继续编辑我的草稿</button>
      </article>}
      <button className="primary" onClick={()=>void save()} disabled={saving||!!conflict||text.trim()===note?.text||text.length>ALBUM_NOTE_LIMIT}>
        {text.trim()?'保存我的文字':clear?'确认清除我的文字':note?.text?'清除我的文字':'保存我的文字'}
      </button>
      {detail.stories.length>0&&<article><h3>时光簿里的这张照片</h3>
        {detail.stories.map(item=><p key={item.id}>{item.date} · {item.title}</p>)}</article>}
    </>}
  </section>;
}
