import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { Look } from '../../../packages/contracts/chat.ts';
import { Portraits } from '../art.tsx';
import { roomCompactQuery } from '../navigation/pages.ts';
import type { PortraitPhotoUrls } from './portraitPhotos.ts';

export function RoomFrame({ look, photos, menu, children }: {
  look: Look; photos: PortraitPhotoUrls; menu: ReactNode; children: ReactNode;
}) {
  const frame = useRef<HTMLDivElement>(null);
  // The phone can sample either the document canvas or its sticky top edge.
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return;
    const root = document.documentElement;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    const initial = meta?.content;
    const paper = getComputedStyle(el).getPropertyValue('--paper').trim();
    root.dataset.roomTheme = look.theme;
    root.style.setProperty('--room-edge', paper);
    if (meta) meta.content = paper;
    return () => {
      delete root.dataset.roomTheme;
      root.style.removeProperty('--room-edge');
      if (meta && initial !== undefined) meta.content = initial;
    };
  }, [look.theme]);

  // In-app toolbars and keyboards can move the visible window independently
  // of the layout viewport. Leave manual pinch zoom under the user's control.
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const el = frame.current;
    if (!el) return;
    const mobile = matchMedia(roomCompactQuery);
    function resize() {
      if (!el || (viewport && Math.abs(viewport.scale - 1) > 0.02)) return;
      const height = Math.round(viewport?.height || window.innerHeight);
      // WebKit can report offsets outside the layout viewport during a fling.
      // Only follow the real space left by a reduced viewport (e.g. keyboard).
      const layout = Math.max(document.documentElement.clientHeight, window.innerHeight);
      const top = Math.max(0, Math.min(layout - height, Math.round(viewport?.offsetTop || 0)));
      if (height < 1) return;
      el.style.setProperty('--visible-height', height + 'px');
      el.style.setProperty('--visible-top', top + 'px');
      el.dataset.compact = String(mobile.matches && height < 445);
    }
    let frameId = 0;
    let later = 0;
    function schedule() {
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(resize);
      clearTimeout(later);
      later = window.setTimeout(resize, 320);
    }
    resize();
    const events = ['resize','orientationchange','pageshow','focusin','focusout'];
    for (const name of events) window.addEventListener(name, schedule);
    viewport?.addEventListener('resize', schedule);
    viewport?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frameId);
      clearTimeout(later);
      for (const name of events) window.removeEventListener(name, schedule);
      viewport?.removeEventListener('resize', schedule);
      viewport?.removeEventListener('scroll', schedule);
    };
  }, []);

  return <Portraits.Provider value={{ faces: look.faces, photos }}>
    <div ref={frame} className={'room ' + look.theme + (look.large ? ' large' : '')}>
      <aside className="sidebar">{menu}</aside>
      {children}
    </div>
  </Portraits.Provider>;
}
