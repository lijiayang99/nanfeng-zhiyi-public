import {PhotoBack,type PhotoBackProps} from './pages/PhotoBack.tsx';
import { WishArt } from './wishes/WishArt.tsx';
import { wishFor } from './wishes/catalog.ts';
import { useOverlayBack } from './navigation/overlayBack.ts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parseCallBody, type Attachment, type CallBody, type Message } from '../../packages/contracts/chat.ts';
import { formatDuration } from './format/formatDuration.ts';
import { Avatar, Icon } from './art.tsx';
import { ShortVideoBubble } from './room/ShortVideo.tsx';

export function attachmentUrl(attachment: Attachment) {
  return '/api/room/attachments/' + attachment.id;
}
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
export const time = (stamp: string) => clock.format(new Date(stamp));
export function day(stamp: string) {
  const date = new Date(stamp), today = new Date();
  if (date.toDateString() === today.toDateString()) return '今天';
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return '昨天';
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
}
function callEventText(body: CallBody) {
  const media = body.media === 'video' ? '视频' : '语音';
  switch (body.outcome) {
    case 'answered': return media + '通话' + (body.durationMs === null ? '' : ' · ' + formatDuration(body.durationMs));
    case 'missed': return '未接' + media + '通话';
    case 'declined': return '已拒绝' + media + '通话';
    case 'canceled': return '已取消' + media + '通话';
    case 'failed': return media + '通话中断';
  }
}
export function summary(message: Message) {
  if (message.recalled) return '消息已撤回';
  if (message.clip) return '[短片]';
  if (message.bodyType === 'call') {
    const body = parseCallBody(message.body);
    return body ? callEventText(body) : '通话记录';
  }
  return message.body ?? (message.bodyType === 'image' ? '[图片]' : '[语音]');
}

function Voice({ src }: { src: string }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const audio = ref.current;
    return () => { audio?.pause(); };
  }, []);
  const [playing, setPlaying] = useState(false);
  const [length, setLength] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState(false);
  async function toggle() {
    const audio = ref.current;
    if (!audio) return;
    if (!audio.paused) { audio.pause(); return; }
    for (const el of document.querySelectorAll<HTMLAudioElement>('.voice audio')) if (el !== audio) el.pause();
    if (error) { setError(false); audio.load(); }
    try { await audio.play(); } catch { setError(true); }
  }
  return <button type="button" className="voice" onClick={() => void toggle()} aria-label={playing ? '暂停语音' : '播放语音'}>
    <audio ref={ref} aria-label="语音消息" preload="metadata" src={src} onDurationChange={e => {
      if (Number.isFinite(e.currentTarget.duration)) setLength(e.currentTarget.duration);
    }} onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onTimeUpdate={e => setElapsed(e.currentTarget.currentTime)} onEnded={() => setElapsed(0)} onError={() => setError(true)} />
    <Icon name={playing ? 'pause' : 'play'} solid={!playing} size={18} />
    {error ? '加载失败，重试' : <><svg className={playing ? 'waves playing' : 'waves'} viewBox="0 0 103 28" aria-hidden="true">
      {[4, 8, 13, 9, 19, 24, 13, 8, 10, 6, 13, 17, 7, 14, 23, 18, 9, 16, 6, 4, 10, 14, 10, 5, 3].map((h, i) =>
        <path key={i} stroke={length && i / 25 < elapsed / length ? 'var(--accent)' : 'currentColor'} strokeWidth="2.4"
          strokeLinecap="round" d={'M' + (i * 4 + 3) + ' ' + (14 - h / 2) + 'v' + h} />)}
    </svg><small>{length || elapsed ? formatDuration(1000 * (playing ? elapsed : length || elapsed)) : '语音'}</small></>}
  </button>;
}

type MessageProps = {
  message: Message; mine: boolean; peerName: string; onOpenImage(src: string): void;
  loadClip: boolean; playClip: boolean; onOpenClip(message: Message): void; onExit(): void;
  onGreet():void; onAction(message: Message): void; onLocate(seq: number): void; readOnly?: boolean;
};
export function MessageItem({ message: m, mine, peerName, onOpenImage, loadClip, playClip, onOpenClip, onExit, onGreet, onAction, onLocate, readOnly = false }: MessageProps) {
  const label = mine ? '我' : peerName;
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const long = useRef(false);
  function cancel() { clearTimeout(press.current); }
  useEffect(() => cancel, []);
  if (m.recalled) return <li id={'msg-' + m.seq} className="withdrawn">
    <span>{mine ? '你' : peerName}撤回了一条消息</span>
  </li>;
  if (m.bodyType === 'call') {
    const body = parseCallBody(m.body);
    const detail = <><Icon name={body?.media === 'video' ? 'video' : 'phone'} size={15} />
      {summary(m)} <time dateTime={m.createdAt}>{time(m.createdAt)}</time>{m.favorite && <Icon name="star" size={13} solid />}</>;
    return <li id={'msg-' + m.seq} className="call-event">
      {readOnly ? <span>{detail}</span> : <button onClick={() => onAction(m)}>{detail}</button>}
    </li>;
  }
  const ref = m.replyTo;
  const wish = m.bodyType === 'text' && !m.clip && !ref ? wishFor(m.body, m.replyPolicy, m.origin) : undefined;
  const quotedWish = ref && !ref.clip && wishFor(ref.body, ref.replyPolicy, ref.origin);
  return <li className={'line ' + (mine ? 'mine' : 'theirs')} id={'msg-' + m.seq}>
    {mine || readOnly ? <Avatar id={m.speakerId} size={36} /> : <button className="peer-greet" aria-label={'给'+peerName+'送心意'} onClick={onGreet}><Avatar id={m.speakerId} size={36}/></button>}
    <div className="unit">
      <span className="sr-only">{label}：</span>
      {m.origin === 'ai' && <span className="light-label"><Icon name="lamp" size={14} />小灯值班 · 自动回复</span>}
      <div data-unread-seq={!readOnly && !mine && !m.readByPeer ? m.seq : undefined}
        className={wish ? 'bubble wish-bubble' : 'bubble ' + (m.clip ? 'clip' : m.bodyType)} onContextMenu={readOnly ? undefined : e => { e.preventDefault(); cancel(); onAction(m); }}
        onPointerDown={readOnly ? undefined : e => { long.current = false; if (e.pointerType === 'touch') press.current = setTimeout(() => { long.current = true; onAction(m); }, 540); }}
        onPointerUp={cancel} onPointerCancel={cancel} onPointerMove={e => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 4) cancel(); }}
        onClickCapture={e => { if (long.current) { e.stopPropagation(); long.current = false; } }}>
        {ref?.recalled ? <span className="quotation">引用的消息已撤回</span> : ref && <button className="quotation" onClick={() => onLocate(ref.seq)}>
          {(ref.speakerId === m.speakerId ? mine : !mine) ? '我' : peerName}{ref.origin === 'ai' ? ' · AI' : ''} · {quotedWish ? <WishArt wish={quotedWish} still/> : summary(ref)}
        </button>}
        {wish ? readOnly ? <WishArt wish={wish} lazy/> :
          <button type="button" className="wish-action" aria-label={wish.label+'，只留言，消息操作'} onClick={()=>onAction(m)}>
            <WishArt wish={wish} lazy/>
          </button> :
          m.clip ? <ShortVideoBubble clip={m.clip} canLoad={loadClip} canPlay={playClip} onExit={onExit} onPlay={() => onOpenClip(m)} /> :
            m.bodyType === 'text' && <p onClick={readOnly ? undefined : () => onAction(m)}>{m.body}</p>}
        {m.attachment?.kind === 'image' && <button className="image-bubble" onClick={() => onOpenImage(attachmentUrl(m.attachment!))} aria-label="查看大图">
          <img src={attachmentUrl(m.attachment)} alt="图片消息" loading="lazy" width={m.attachment.width ?? undefined} height={m.attachment.height ?? undefined} />
        </button>}
        {m.attachment?.kind === 'audio' && <Voice src={attachmentUrl(m.attachment)} />}
      </div>
      {readOnly ? <span className="meta"><time dateTime={m.createdAt}>{time(m.createdAt)}</time></span>
      : <button className="meta" aria-label={'消息操作 ' + time(m.createdAt) + (mine && m.readByPeer ? '，对方已读' : '')} onClick={() => onAction(m)}>
        {m.favorite && <Icon name="star" solid size={13} />}
        <time dateTime={m.createdAt}>{time(m.createdAt)}</time>
        {mine && m.readByPeer && <span className="read-dot" role="img" aria-label="对方已读" title="对方已读" />}
        <Icon name="more" size={14} />
      </button>}
    </div>
  </li>;
}

export function ImageViewer({ src, onClose, locate, album, suspended, resumeCall, requestRemoval }: {
  album?:Omit<PhotoBackProps,'leave'|'register'|'close'>; src:string; onClose():void; locate?():void;
  suspended?:boolean; resumeCall?():void; requestRemoval?():void;
}) {
  const [zoom, setZoom] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [back,setBack]=useState(false);
  const confirmLeave=useRef<null|(()=>boolean)>(null);
  function leave(){
    if(!back){onClose();return}
    if(confirmLeave.current?.()!==false){if(album?.removed)onClose();else setBack(false);}
  }
  useOverlayBack(!suspended,leave);
  useLayoutEffect(()=>{
    if(album?.removed && !back)onClose();
  },[album?.removed,back,onClose]);
  useLayoutEffect(()=>{
    if(dialog.current)dialog.current.scrollTop=0;
  },[back]);
  useLayoutEffect(() => {
    const modal = dialog.current;
    if(!suspended)modal?.showModal();
    return () => modal?.close();
  }, [suspended]);
  return <dialog ref={dialog} className={'image-viewer'+(back?' paper-back':'')} aria-label={back?'照片背面':'图片大图'} onCancel={e=>{e.preventDefault();leave()}}
    onClick={e => { if (e.target === e.currentTarget) leave(); }}>
    {back&&album?<PhotoBack {...album} register={confirmLeave} leave={leave} close={onClose}/>:<>
    <button className={zoom ? 'zoomed' : ''} aria-label={zoom ? '还原图片' : '放大图片'} onClick={() => setZoom(!zoom)}>
      <img src={src} alt="图片大图" />
    </button>
    {album && !album.removed && <div className="viewer-album-actions">
      <button type="button" className="flip-photo" onClick={()=>setBack(true)}>
        <Icon name="heart" size={17}/>翻到背面
      </button>
      {requestRemoval && <button type="button" className="viewer-remove" onClick={()=>{
        onClose();
        requestRemoval();
      }}>
        <Icon name="trash" size={17}/>从相册移除
      </button>}
    </div>}
    {locate&&<button className="viewer-locate" onClick={locate}>查看原消息</button>}
    <button className="viewer-close round" onClick={onClose} aria-label="关闭大图"><Icon name="close" /></button>
    </>}
    {resumeCall&&<button className="option photo-resume" onClick={resumeCall}>返回通话</button>}
  </dialog>;
}
