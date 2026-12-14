import { useEffect, useRef, useState } from 'react';
import {
  sameWallpaper, validWallpaperView, wallpaperPresets, type Wallpaper, type WallpaperChange, type WallpaperPreset,
  type WallpaperScope, type WallpaperView,
} from '../../../packages/contracts/wallpaper.ts';
import { ApiError, request } from '../api.ts';
import { wallpaperPath, WallpaperLayer, useWallpaperImage, visibleWallpaper, type useRoomWallpaper } from '../room/wallpaper.tsx';
import { albumImageUrl } from './LibraryAlbum.tsx';
import { useAlbumOrder } from './useAlbumOrder.ts';

const labels: Record<WallpaperPreset, string> = { theme:'主题原样', mist:'浅雾', dusk:'柔光' };
const CONFIRM_DELAY = 750;

function PhotoPicker({ revision, orderRevision, choose }: { revision:number; orderRevision:number; choose(id:string):void }) {
  const album=useAlbumOrder('',revision,orderRevision);
  return <>
    <div className="wallpaper-picker" role="group" aria-label="从双人相册选壁纸">
      {album.page?.photos.map((photo,index)=><button type="button" key={photo.id} aria-label={`预览相册照片 ${index+1}`}
        onClick={()=>choose(photo.id)}><img src={albumImageUrl(photo.id)} alt="" loading="lazy" decoding="async"/></button>)}
    </div>
    {album.failure ? <button className="option" type="button" onClick={album.retry}>重新加载相册</button> :
      album.loading ? <p role="status">正在打开相册…</p> :
        album.page?.more ? <button className="option" type="button" onClick={album.more}>更多相册照片</button> :
          !album.page?.photos.length && <p className="hint">相册暂时还没有照片，可以先选一款预设。</p>}
  </>;
}

export type WallpaperPanelProps = {
  memberId:string; settings:ReturnType<typeof useRoomWallpaper>; verified:boolean; verify():void;
  albumRevision:number; orderRevision:number; activePhotoUnavailable:boolean; onExit():void;
};

export default function WallpaperPanel({ mode }: { mode: WallpaperPanelProps }) {
  const { memberId, settings, verified, verify, albumRevision, orderRevision, activePhotoUnavailable, onExit }=mode;
  const { view, failed, legacy, reload }=settings;
  const [scope,setScope]=useState<WallpaperScope>('personal');
  const [draft,setDraft]=useState<WallpaperChange>();
  const [submitted,setSubmitted]=useState<string>();
  const [picking,setPicking]=useState(false);
  const [pending,setPending]=useState(false);
  const [notice,setNotice]=useState('');
  const [photoAttempt,setPhotoAttempt]=useState(0);
  const [armed,setArmed]=useState<{changeId:string; view:WallpaperView; src?:string}>();
  const writing=useRef<AbortController>(null);
  const selected=draft ? draft.value ?? (scope==='personal' ? view?.shared.value ?? null : null) : null;
  const image=useWallpaperImage(verified&&view&&selected?.kind==='photo'?selected.id:undefined,onExit,albumRevision+photoAttempt);
  const current=view?.[scope];
  const confirmed=!!draft && submitted===draft.changeId && current?.version===draft.changeId && sameWallpaper(current.value,draft.value);
  const conflicted=!!draft&&!!current&&current.version!==draft.version&&current.version!==draft.changeId;
  const previewSrc=selected?.kind==='photo'?image?.src:undefined;
  const ready=verified&&!!view&&!!draft&&!conflicted&&!confirmed&&(selected?.kind!=='photo'||!!previewSrc);
  const canConfirm=ready&&!!armed&&armed.changeId===draft?.changeId&&armed.view===view&&armed.src===previewSrc;

  useEffect(()=>()=>writing.current?.abort(),[]);
  useEffect(()=>{
    if(!ready||!draft||!view)return;
    const timer=window.setTimeout(()=>setArmed({changeId:draft.changeId,view,src:previewSrc}),CONFIRM_DELAY);
    return ()=>window.clearTimeout(timer);
  },[draft,previewSrc,ready,view]);
  useEffect(()=>{
    if(confirmed&&!pending){
      setDraft(undefined);
      setSubmitted(undefined);
      setNotice(scope==='shared'?'已保存共同壁纸。':'已保存我的壁纸。');
    }
  },[confirmed,pending,scope]);

  function preview(value:Wallpaper|null) {
    if(!view||pending)return;
    setDraft({scope,version:view[scope].version,changeId:crypto.randomUUID(),value});
    setSubmitted(undefined);
    setPicking(false);
    setNotice('');
  }

  async function save() {
    if(!draft||!canConfirm||writing.current)return;
    const controller=writing.current=new AbortController();
    const {signal}=controller;
    setPending(true);
    setNotice('');
    setSubmitted(draft.changeId);
    try{
      const reply=await request<unknown>(wallpaperPath,{method:'PUT',body:JSON.stringify(draft),signal});
      if(signal.aborted)return;
      if(validWallpaperView(reply)&&reply.memberId!==memberId){onExit();return;}
      if(!validWallpaperView(reply)||reply[scope].version!==draft.changeId||!sameWallpaper(reply[scope].value,draft.value))
        throw new Error('Invalid wallpaper confirmation');
      setNotice('正在核对保存结果…');
    }catch(error){
      if(signal.aborted)return;
      if(error instanceof ApiError&&error.status===401)onExit();
      else setNotice(error instanceof ApiError&&error.status===409
        ? '壁纸或照片已有变化，请核对后再确认。' : '没有收到保存确认，请核对后按原选择重试。');
    }finally{
      writing.current=null;
      if(!signal.aborted){setPending(false);reload();}
    }
  }

  if(legacy)return null;
  const saved=current?.value;
  const display=saved?(saved.kind==='photo'?'相册照片':labels[saved.preset]):scope==='personal'?'跟随共同壁纸':'主题原样';
  return <section className="wallpaper-settings" aria-label="聊天壁纸" data-keep-open={pending||!!draft||picking}>
    <h3>聊天壁纸</h3>
    {!verified ? <button type="button" className="option" onClick={verify}>核对壁纸身份</button> : !view ? <>
      <p role="status">{failed?'暂时无法核对壁纸。':'正在核对壁纸…'}</p>
      {failed&&<button type="button" className="option" onClick={reload}>重新读取壁纸</button>}
    </> : <>
      <div className="wallpaper-scopes" role="group" aria-label="壁纸使用范围">
        {(['personal','shared'] as const).map(value=><button type="button" className="option" key={value} aria-pressed={scope===value}
          disabled={pending} onClick={()=>{if(scope!==value){setScope(value);setDraft(undefined);setSubmitted(undefined);setPicking(false);setNotice('');}}}>{value==='personal'?'我的壁纸':'共同壁纸'}</button>)}
      </div>
      <p className="hint">当前为{display}。{scope==='personal'?'仅你可见，优先于共同壁纸。':'两个人都可更改，各自的个人壁纸仍优先。'}</p>
      {activePhotoUnavailable&&<div role="status"><p>当前壁纸照片暂未加载，聊天已使用主题原样。</p>
        <button type="button" className="option" onClick={reload}>重新加载当前壁纸</button>
      </div>}
      <div className="wallpaper-choices">
        <button type="button" className="option" disabled={pending} onClick={()=>preview(null)}>{scope==='personal'?'跟随共同壁纸':'恢复主题原样'}</button>
        {wallpaperPresets.filter(preset=>scope==='personal'||preset!=='theme').map(preset=><button key={preset} type="button" className="option"
          disabled={pending} onClick={()=>preview({kind:'preset',preset})}>{labels[preset]}</button>)}
        <button type="button" className="option" disabled={pending} onClick={()=>setPicking(value=>!value)}>{picking?'收起相册选图':'从双人相册选图'}</button>
      </div>
      {picking&&<PhotoPicker revision={albumRevision} orderRevision={orderRevision} choose={id=>preview({kind:'photo',id})}/>}
      {draft&&<section className="wallpaper-settings" aria-label="壁纸预览">
        <h3>壁纸预览</h3>
        <div className={'wall wallpaper-preview'+(visibleWallpaper(selected,image?.src)?' custom-wallpaper':'')}>
          <WallpaperLayer choice={selected} src={image?.src}/>
          <p className="bubble">今晚的风很轻。</p><p className="bubble mine">慢慢聊。</p>
        </div>
        {selected?.kind==='photo'&&!image?.src&&<p role="status">{image?.missing?'照片已移出相册。':image?.failed?'暂时无法加载照片。':'正在加载照片…'}</p>}
        {image?.failed&&<button type="button" className="option" onClick={()=>setPhotoAttempt(value=>value+1)}>重试照片</button>}
        {conflicted&&<div role="status"><p>当前壁纸已变更为{display}，请重新核对。</p>
          <button type="button" className="option" onClick={()=>preview(draft.value)}>按最新设置核对预览</button>
        </div>}
        <div className="wallpaper-actions">
          <button className="option" type="button" disabled={pending} onClick={()=>{setDraft(undefined);setNotice('');}}>取消预览</button>
          <button type="button" className="primary" disabled={pending||!canConfirm}
            onClick={()=>void save()}>{scope==='personal'?'确认我的壁纸':'确认共同壁纸'}</button>
        </div>
      </section>}
      {notice&&<p role="status">{notice}</p>}
    </>}
  </section>;
}
