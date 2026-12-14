import {useEffect, useEffectEvent} from 'react';
import {activeAlbumIds} from './albumTransfer.ts';
import {ApiError} from '../api.ts';

// Revalidate only the small set in use. A page of thumbnails is never proof of removal.
export function useActiveAlbum(ids: string[], revision: number | undefined,
  onRemoved: (removed: ReadonlySet<string>) => void, onFailure?: (error: unknown) => void) {
  const key = ids.join(',');
  const removed = useEffectEvent(onRemoved);
  const failed = useEffectEvent((error: unknown) => onFailure?.(error));
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const selected = key.split(',');
    let timer: number | undefined;
    async function check(retry: boolean) {
      try {
        const active = await activeAlbumIds(selected, controller.signal);
        if (controller.signal.aborted) return;
        const missing = selected.filter(id=>!active.has(id));
        if (missing.length) removed(new Set(missing));
      } catch (error) {
        if (controller.signal.aborted) return;
        // An old server, a network error or a timeout must never remove draft content.
        if (retry && (!(error instanceof ApiError) || error.status >= 500))
          timer = window.setTimeout(()=>void check(false), 1200);
        else failed(error);
      }
    }
    void check(true);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key,revision]);
}
