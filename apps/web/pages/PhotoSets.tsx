import {useLayoutEffect,useRef,useState,type RefObject} from 'react';
import {appliedChange,SET_LIMIT,SET_NAME_LIMIT,SET_PHOTO_LIMIT,validPhotoSets,validPhotoSet,
  type PhotoSet,type PhotoSets,type SetChange} from '../../../packages/contracts/photoSets.ts';
import type {Room} from '../../../packages/contracts/chat.ts';
import {ApiError,request} from '../api.ts';
import {Icon} from '../art.tsx';
import {albumImageUrl,LibraryAlbum} from './LibraryAlbum.tsx';
import './photoSets.css';

type Props={
  room:Room; online:boolean; revision:number; albumRevision:number; orderRevision:number;
  intercept:RefObject<(()=>boolean)|null>; expired():void;
  view(image:{src:string;activeAlbumId:string}):void;
};
type Position={id:string;index:number;top:number};
type Mode='view'|'create'|'rename'|'pick'|'manage'|'delete';
const url='room/photo-sets';

// On compact screens the confirmation can occupy the original button's
// coordinates. A second tap from the first gesture must never remove a set.
function ConfirmRemoval({locked,remove}:{locked:boolean;remove():void}){
  const [armed,arm]=useState(false);
  useLayoutEffect(()=>{
    arm(false);
    if(locked)return;
    const timer=window.setTimeout(()=>arm(true),750);
    return ()=>window.clearTimeout(timer);
  },[locked]);
  return <button className="option" disabled={locked||!armed} onClick={remove}>确认删除分类</button>;
}

export function PhotoCollections({room,online,revision,albumRevision,orderRevision,intercept,expired,view}:Props){
  const [data,setData]=useState<PhotoSets>();
  const [current,setCurrent]=useState<string>();
  const [options,toggle]=useState(false);
  const [mode,setMode]=useState<Mode>('view');
  const [base,setBase]=useState(0);
  const [name,setName]=useState('');
  const [chosen,select]=useState<string>();
  const [issue,setIssue]=useState('');
  const [retry,setRetry]=useState(0);
  const [failed,setFailed]=useState(false);
  const [busy,setBusy]=useState(false);
  const [discard,setDiscard]=useState(false);
  const writing=useRef<AbortController>(null);
  const [verify,setVerify]=useState<SetChange>();
  const set=data?.items.find(item=>item.id===current);
  const stale=!!data&&mode!=='view'&&base!==data.revision;
  const locked=!online||busy||!!verify||failed||!data;
  const naming=mode==='create'||mode==='rename';
  const deleted=!!data&&!set&&mode==='rename';
  const full=!!data&&data.items.length>=SET_LIMIT&&mode==='create';
  const shelf=useRef<Position>(undefined);
  const grid=useRef<Position>(undefined);
  function remember(id:string,index:number):Position{
    return {id,index,top:panel.current?.closest('.page-scroll')?.scrollTop??0};
  }
  const panel=useRef<HTMLDivElement>(null);
  const newId=useRef('');

  function enter(next:Mode){
    toggle(false);
    if(next==='view'&&deleted)setCurrent(undefined);
    setBase(data?.revision??0);
    setMode(next);setDiscard(false);select(undefined);setIssue('');
    toggle(false);
    if(next==='create')newId.current=crypto.randomUUID();
    setName(next==='rename'?set?.name??'':'');
  }
  function back(){
    if(busy||verify&&!failed&&online)return;
    if(options)toggle(false);
    else if(discard)setDiscard(false);
    else if(naming&&name.trim()&&name!==(set?.name??''))setDiscard(true);
    else if(mode!=='view')enter('view');
    else setCurrent(undefined);
  }
  useLayoutEffect(()=>{
    if((!current&&mode==='view'&&!busy&&!verify)||((failed||!online)&&mode==='view'&&!current))return;
    intercept.current=()=>{back();return true;};
    return ()=>{intercept.current=null;};
  });
  useLayoutEffect(()=>{
    const root=panel.current;
    if(!root)return;
    if(chosen&&mode==='manage'){
      root.querySelector('.set-decision')?.scrollIntoView({block:'center'});
      return;
    }
    if(!current)grid.current=undefined;
    const target=current?grid:shelf;
    const saved=mode==='view'?target.current:undefined;
    root.closest('.page-scroll')?.scrollTo(0,saved?.top??0);
    if(saved){
      const entries=[...root.querySelectorAll<HTMLButtonElement>('[data-set-entry]')];
      const button=entries.find(button=>button.dataset.setEntry===saved.id)??entries[Math.min(saved.index,entries.length-1)];
      (button??root.querySelector<HTMLButtonElement>('.set-bar button'))?.focus({preventScroll:true});
      target.current=undefined;
    }
  },[mode,current,discard,chosen]);
  useLayoutEffect(()=>()=>writing.current?.abort(),[]);
  useLayoutEffect(()=>{
    const controller=new AbortController();
    setFailed(false);
    if(!online){setData(undefined);return;}
    void request<PhotoSets>(url,{signal:controller.signal}).then(result=>{
      if(controller.signal.aborted)return;
      if(!validPhotoSets(result))throw Error();
      setData(result);
      if(verify){
        if(appliedChange(result,verify)){
          setCurrent(verify.action==='remove'?undefined:verify.item.id);
          setMode('view');setDiscard(false);select(undefined);setIssue('');
        }else{
          setIssue('本次操作未确认，请重新核对分类与可用照片。');
        }
        setVerify(undefined);
      }
    }).catch(error=>{
      if(controller.signal.aborted)return;
      if(error instanceof ApiError&&error.status===401)return expired();
      setFailed(true);setData(undefined);
    });
    return ()=>controller.abort();
  },[online,revision,albumRevision,retry,verify,expired]);
  useLayoutEffect(()=>{
    if(!data||busy||verify)return;
    if(current&&!set){
      if(mode==='rename')return; // Keep the local title available for copying.
      setMode('view');setCurrent(undefined);setDiscard(false);select(undefined);
      setIssue('这个分类已删除。原照片不受分类删除影响。');
    }else if(stale&&(mode==='delete'||mode==='manage')){
      setMode('view');select(undefined);
      setIssue('相册分类有变化，请重新选择并确认。');
    }
  },[current,set,data,mode,stale,busy,verify]);

  async function save(change:SetChange){
    if(locked||writing.current||stale)return;
    const controller=writing.current=new AbortController();
    setBusy(true);setIssue('');
    try{
      // A write receipt may be stale. Confirm the exact version and content
      // with a new read, including after a timeout. Never replay automatically.
      await request(url,{method:'PUT',body:JSON.stringify(change),signal:controller.signal});
    }catch(error){
      if(controller.signal.aborted)return;
      if(error instanceof ApiError&&error.status===401)return expired();
    }finally{
      writing.current=null;
      if(!controller.signal.aborted){setVerify(change);setBusy(false);}
    }
  }
  function update(item:PhotoSet){
    void save({action:'update',item,revision:base});
  }
  function title(){
    if(full||deleted||mode==='rename'&&!set)return;
    const item=set?{...set,name:name.trim()}:{id:newId.current,name:name.trim(),coverId:null,photoIds:[]};
    if(!validPhotoSet(item))return setIssue('请填写 1 至 '+SET_NAME_LIMIT+' 个字符的名称。');
    if(data?.items.some(entry=>entry.id!==item.id&&entry.name===item.name))return setIssue('已有同名分类，请换一个名称。');
    void save({action:set?'update':'create',item,revision:base});
  }
  function detach(item:PhotoSet,id:string){
    const photoIds=item.photoIds.filter(photo=>photo!==id);
    update({...item,photoIds,coverId:item.coverId===id?photoIds[0]??null:item.coverId});
  }
  return <div className="photo-sets" ref={panel} data-keep-open={mode!=='view'||busy||!!verify}>
    {!online?<p role="status">重新连接后会核对分类。</p>:failed?
      <button className="option" onClick={()=>setRetry(n=>n+1)}>重新读取分类</button>:
      (busy||verify||!data)&&<p role="status">正在核对分类…</p>}
    {issue&&<p role="alert">{issue}</p>}
    {deleted&&<p role="alert">这个分类已在其他设备删除。未保存的名称仍可复制，不会自动重建。</p>}
    {full&&<p role="alert">已达 {SET_LIMIT} 本上限。名称保留在本页，请先整理已有分类。</p>}
    {stale&&!locked&&!deleted&&!full&&(mode==='pick'||naming)&&<section className="set-decision">
      <p>分类已有变化。{set?'当前分类「'+set.name+'」有 '+set.photoIds.length+' 张。':''}确认后才可继续。</p>
      <button className="option" onClick={()=>{setIssue('');setBase(data!.revision);}}>按最新分类继续</button>
    </section>}
    {discard?<section className="set-decision">
      <p>放弃未保存的相册名称？</p>
      <button className="option" onClick={()=>setDiscard(false)}>继续编辑</button>
      <button className="option" onClick={()=>enter('view')}>放弃名称</button>
    </section>:naming?<section className="set-decision">
      <label>相册名称<input value={name} readOnly={deleted} disabled={busy||!!verify} onChange={e=>setName(e.target.value)} autoComplete="off"/></label>
      <button className="option" disabled={busy} onClick={back}>取消</button>
      <button className="primary" disabled={locked||stale||deleted||full||!name.trim()} onClick={title}>{mode==='create'?'确认新建':'保存名称'}</button>
    </section>:mode==='pick'?<>
      <button className="option" disabled={busy} onClick={back}>返回分类</button>
      <p>选择已有照片加入「{set?.name}」。每次最多 9 张，同一张不会重复加入。</p>
      <div inert={busy||!!verify}><LibraryAlbum room={room} picker pickerLabel="加入分类" pickerLocked={locked||stale||!set}
        revision={albumRevision} orderRevision={orderRevision} onMemory={photos=>{
          if(!set)return;
          const photoIds=[...new Set([...set.photoIds,...photos.map(photo=>photo.id)])];
          if(photoIds.length===set.photoIds.length)return setIssue('所选照片都在这个分类中。');
          if(photoIds.length>SET_PHOTO_LIMIT)return setIssue('每本最多 '+SET_PHOTO_LIMIT+' 张，请减少选择。');
          update({...set,photoIds,coverId:set.coverId??photoIds[0]});
        }}/></div>
    </>:!data?null:!set?<>
      <div className="set-bar"><h2>一起整理的相册</h2><button className="option" disabled={locked||data.items.length>=SET_LIMIT} onClick={()=>enter('create')}>新建相册</button></div>
      <small className="set-count">{data.items.length} / {SET_LIMIT} 本</small>
      <div className="set-shelf">{data.items.map((item,index)=><button key={item.id} data-set-entry={item.id} className="set-card" aria-label={'打开分类 '+item.name}
        onClick={()=>{shelf.current=remember(item.id,index);setIssue('');toggle(false);setCurrent(item.id);}}>
        <span className="set-cover">{item.coverId?<img loading="lazy" src={albumImageUrl(item.coverId)} alt="相册封面"/>:<Icon name="feed" size={38}/>}</span>
        <strong>{item.name}</strong><small>{item.photoIds.length} 张</small>
      </button>)}</div>
      {!data.items.length&&<p className="hint">新建一本相册，再从双人相册里挑选照片。</p>}
    </>:<>
      {mode==='view'&&<button className="set-all" onClick={()=>{toggle(false);setCurrent(undefined);}}>全部分类</button>}
      <div className="set-bar"><h2>{set.name}</h2><span>{set.photoIds.length} / {SET_PHOTO_LIMIT} 张</span></div>
      {mode==='delete'?<section className="set-decision">
        <p>删除「{set.name}」这个分类？保留双人相册及其他分类中的照片、背面文字和回忆。</p>
        <button className="option" onClick={back}>保留分类</button>
        <ConfirmRemoval key={set.id+':'+base} locked={locked||stale} remove={()=>void save({action:'remove',id:set.id,revision:base})}/>
      </section>:mode==='manage'?<section className="set-decision">
        <button className="option" onClick={back}>结束整理</button>
        {chosen&&set.photoIds.includes(chosen)?<>
          <img src={albumImageUrl(chosen)} alt="选中的分类照片"/>
          <button className="option" disabled={locked||stale||set.coverId===chosen} onClick={()=>update({...set,coverId:chosen})}>设为封面</button>
          <button className="option" disabled={locked||stale} onClick={()=>detach(set,chosen)}>仅移出分类</button>
        </>:<p>点选照片设置封面，或只从这个分类中移出。</p>}
      </section>:<>
        <div className="set-bar set-tools">
          <button className="option" disabled={locked||set.photoIds.length>=SET_PHOTO_LIMIT} onClick={()=>enter('pick')}>添加照片</button>
          <button className="option" disabled={locked||!set.photoIds.length} onClick={()=>enter('manage')}>整理照片</button>
          <button className="set-more" aria-label="分类设置" aria-expanded={options} onClick={()=>toggle(!options)}><Icon name="more"/></button>
        </div>
        {options&&<div className="set-bar set-options">
          <button className="option" disabled={locked} onClick={()=>enter('rename')}>更改名称</button>
          <button className="option" disabled={locked} onClick={()=>enter('delete')}>删除分类</button>
        </div>}
      </>}
      <div className="set-grid">{set.photoIds.map((id,index)=><button key={id} data-set-entry={id} aria-label={(mode==='manage'?'整理照片 ':'查看照片 ')+(index+1)}
        disabled={locked||mode==='delete'} aria-pressed={mode==='manage'?chosen===id:undefined}
        onClick={()=>{
          if(mode==='manage'){grid.current=remember(id,index);select(id);}
          else view({src:albumImageUrl(id),activeAlbumId:id});
        }}>
        <img src={albumImageUrl(id)} loading="lazy" alt="分类照片"/>
        {set.coverId===id&&<small>封面</small>}
      </button>)}</div>
      {mode==='manage'&&<p className="hint">仅移出分类会保留原照片和背面文字。</p>}
      {!set.photoIds.length&&mode==='view'&&<p className="hint">从双人相册挑几张照片，装进这一本。</p>}
    </>}
  </div>;
}
