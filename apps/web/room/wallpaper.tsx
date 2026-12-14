import { useEffect, useState } from 'react';
import { validWallpaperView, type Wallpaper, type WallpaperView } from '../../../packages/contracts/wallpaper.ts';
import { ApiError, request, wallpaperPhoto } from '../api.ts';
import './wallpaper.css';

export const wallpaperPath = 'room/wallpaper';

type Read = { key:string; view?:WallpaperView; failed?:boolean; legacy?:boolean };
export function useRoomWallpaper(memberId: string, verified: boolean, revision: number, onExit: () => void) {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<Read>();
  const key = `${memberId}/${revision}/${attempt}`;
  useEffect(() => {
    if (!verified) { setRead(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    void request<WallpaperView>(wallpaperPath,{signal}).then(view => {
      if (signal.aborted) return;
      if (!validWallpaperView(view)) throw new Error('Invalid wallpaper settings');
      if (view.memberId !== memberId) onExit();
      else setRead({key,view});
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExit();
      else if (error instanceof ApiError && error.status === 404) setRead({key,legacy:true});
      else setRead({key,failed:true});
    });
    return () => controller.abort();
  }, [key,memberId,onExit,verified]);
  const current = verified && read?.key === key ? read : undefined;
  return { view:current?.view, failed:current?.failed, legacy:current?.legacy, reload:()=>setAttempt(value=>value+1) };
}

function loadWallpaperImage(src: string, signal: AbortSignal) {
  return new Promise<void>((resolve,reject) => {
    const image = new Image();
    function clean() {
      image.onload = null;
      image.onerror = null;
      signal.removeEventListener('abort',cancel);
    }
    function cancel() {
      clean();
      image.removeAttribute('src');
      reject(new Error('Wallpaper loading cancelled'));
    }
    function failed() {
      clean();
      reject(new Error('Wallpaper could not be decoded'));
    }
    if (signal.aborted) { cancel(); return; }
    signal.addEventListener('abort',cancel,{once:true});
    image.onerror = failed;
    image.onload = () => {
      if (!image.naturalWidth || !image.naturalHeight) { failed(); return; }
      clean();
      resolve();
    };
    image.src = src;
  });
}

export function useWallpaperImage(id: string | undefined, onExit: () => void, revision: number) {
  const [image, setImage] = useState<{id:string;revision:number;src?:string;failed?:boolean;missing?:boolean}>();
  useEffect(() => {
    if (!id) { setImage(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    let src: string | undefined;
    function release() { if(src){URL.revokeObjectURL(src);src=undefined;} }
    void wallpaperPhoto(id,signal).then(async blob => {
      if (signal.aborted) return;
      src=URL.createObjectURL(blob);
      await loadWallpaperImage(src,signal);
      if (!signal.aborted) setImage({id,revision,src});
    }).catch(error => {
      release();
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExit();
      else if (error instanceof ApiError && error.status === 404) setImage({id,revision,missing:true});
      else setImage({id,revision,failed:true});
    });
    return () => { controller.abort(); release(); };
  }, [id,onExit,revision]);
  return image?.id === id && image?.revision === revision ? image : undefined;
}

export function WallpaperLayer({ choice, src }: { choice:Wallpaper | null; src?:string }) {
  if (!choice || !visibleWallpaper(choice,src)) return null;
  return <div className="wallpaper-layer" data-wallpaper={choice.kind==='preset'?choice.preset:'photo'} aria-hidden="true">
    {choice.kind==='photo'&&<img src={src} alt="" draggable={false}/>}
  </div>;
}

export function visibleWallpaper(choice:Wallpaper|null, src?:string) {
  return !!choice && (choice.kind==='preset'?choice.preset!=='theme':!!src);
}
