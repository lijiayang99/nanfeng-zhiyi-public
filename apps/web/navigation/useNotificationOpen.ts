import { useEffect, useEffectEvent } from 'react';
import type { Room } from '../../../packages/contracts/chat.ts';
import { ApiError, request } from '../api.ts';

// A tap is a navigation hint only. Check the current document's bound session
// before exposing chat. A later gesture, route change or tap takes precedence.
export function useNotificationOpen(route: object, member: string, open: () => void,
  expired: () => void, notice: (message: string) => void) {
  const finish = useEffectEvent((origin: object) => {
    if (origin === route && !document.hidden && document.hasFocus()) open();
  });
  const fail = useEffectEvent((error: unknown) => {
    if (error instanceof ApiError && error.status === 401) expired();
    else notice('暂时无法核对登录状态，请稍后再打开聊天。');
  });
  useEffect(() => {
    let workers: ServiceWorkerContainer;
    try { workers = navigator.serviceWorker; } catch { return; }
    if (!workers?.addEventListener) return;
    let pending: AbortController | undefined;
    function cancel() { pending?.abort(); pending = undefined; }
    async function receive(event: MessageEvent) {
      if (event.data !== 'nf:open-chat' || event.origin !== location.origin ||
          !(event.source instanceof ServiceWorker) || event.source.scriptURL !== location.origin + '/push-sw.js') return;
      cancel();
      const check = pending = new AbortController();
      try {
        const room = await request<Room>('room', {signal:check.signal});
        if (room.me.id !== member) throw new ApiError(401);
        if (!check.signal.aborted) finish(route);
      } catch (error) {
        if (!check.signal.aborted) fail(error);
      } finally {
        if (check === pending) pending = undefined;
      }
    }
    const events = ['pointerdown','keydown','input','wheel','touchstart','popstate','pagehide','blur'];
    for (const event of events) window.addEventListener(event,cancel);
    workers.addEventListener('message',receive);
    return () => {
      cancel();
      workers.removeEventListener('message',receive);
      for (const event of events) window.removeEventListener(event,cancel);
    };
  }, [route,member]);
}
