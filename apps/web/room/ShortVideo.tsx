import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ApiError, shortVideoMedia } from '../api.ts';
import { Icon } from '../art.tsx';
import { formatDuration } from '../format/formatDuration.ts';
import { useOverlayBack } from '../navigation/overlayBack.ts';
import { stopVideo } from '../stop-video.ts';
import './short-video.css';

type Clip = {
  id:string; width:number; height:number; durationMs:number; hasAudio:boolean;
};

export function ShortVideoBubble({ clip, canLoad, canPlay, onPlay, onExit }: {
  clip:Clip; canLoad:boolean; canPlay:boolean; onPlay():void; onExit():void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const [near, setNear] = useState(false);
  const [cover, setCover] = useState<{id:string;url:string}>();
  useEffect(() => {
    const node = button.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {rootMargin:'96px'});
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!canLoad || !near) return;
    const control = new AbortController();
    let url: string | undefined;
    void shortVideoMedia(clip.id, 'cover', control.signal).then(blob => {
      if (control.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setCover({id:clip.id,url});
    }).catch(error => {
      if (!control.signal.aborted && error instanceof ApiError && error.status === 401) onExit();
    });
    return () => {
      control.abort();
      if (url) URL.revokeObjectURL(url);
      setCover(undefined);
    };
  }, [canLoad, clip.id, near, onExit]);
  const duration = formatDuration(clip.durationMs);
  const ratio = Math.max(.62, Math.min(2, clip.width / clip.height));
  const size = {'--clip-ratio':ratio,'--clip-width':Math.min(214, Math.round(172 * ratio)) + 'px'} as CSSProperties;
  return <button ref={button} type="button" className="clip-bubble" disabled={!canPlay} onClick={onPlay}
    aria-label={'播放短片，' + duration} style={size}>
    {canLoad && near && cover?.id === clip.id && <img src={cover.url} alt="" onError={() => {
      URL.revokeObjectURL(cover.url);
      setCover(undefined);
    }} />}
    <span className="clip-play"><Icon name="play" size={23} solid /></span>
    <span className="clip-stamp">{!clip.hasAudio && <span>静音</span>}{duration}</span>
  </button>;
}

export function ShortVideoViewer({ id, onClose, onExit }: { id:string; onClose():void; onExit():void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<'loading' | 'ready' | 'play' | 'failed'>('loading');
  useOverlayBack(true, onClose);

  useLayoutEffect(() => {
    const modal = dialog.current;
    modal?.showModal();
    return () => modal?.close();
  }, []);

  useLayoutEffect(() => {
    const player = video.current;
    if (!player) return;
    const control = new AbortController();
    let url: string | undefined;
    function failed() {
      if (!control.signal.aborted) setState('failed');
    }
    const load = async () => {
      try {
        const media = await shortVideoMedia(id, 'video', control.signal);
        if (control.signal.aborted || document.hidden) return;
        url = URL.createObjectURL(media);
        player.src = url;
        setState('ready');
        try { await player.play(); }
        catch (error) {
          if (!control.signal.aborted)
            setState(error instanceof DOMException && error.name === 'NotAllowedError' ? 'play' : 'failed');
        }
      } catch (error) {
        if (control.signal.aborted) return;
        if (error instanceof ApiError && error.status === 401) onExit();
        else failed();
      }
    };
    player.addEventListener('error',failed);
    void load();
    return () => {
      control.abort();
      player.removeEventListener('error', failed);
      stopVideo(player);
      if (url) URL.revokeObjectURL(url);
    };
  }, [attempt, id, onExit]);

  return <dialog ref={dialog} className="clip-viewer" aria-label="短片"
    onCancel={e => { e.preventDefault(); onClose(); }} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="clip-stage">
      <video ref={video} controls={state === 'ready' || state === 'play'} playsInline preload="none"
        aria-label="短片播放器" disablePictureInPicture disableRemotePlayback controlsList="nodownload noremoteplayback nofullscreen"
        onPlaying={() => setState('ready')} />
      {state === 'loading' && <p role="status">正在加载短片…</p>}
      {state === 'play' && <button className="option" type="button" onClick={() => {
        void video.current?.play().catch(() => setState('failed'));
      }}>播放短片</button>}
      {state === 'failed' && <div role="status" className="clip-failure"><p>暂时无法播放这段短片。</p>
        <button className="option" type="button" onClick={() => { setState('loading'); retry(n => n + 1); }}>重试播放</button>
      </div>}
    </div>
    <button className="viewer-close round" type="button" aria-label="关闭短片" autoFocus onClick={onClose}><Icon name="close" /></button>
  </dialog>;
}
