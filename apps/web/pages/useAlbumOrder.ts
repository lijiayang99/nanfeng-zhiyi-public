import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AlbumOrder, AlbumOrderChange, AlbumPage } from '../../../packages/contracts/album.ts';
import { ApiError, request } from '../api.ts';

type Read = { append?: AlbumPage; depth?: number };

async function readAlbum(uploader: string, query: Read, signal: AbortSignal) {
  let page = query.append;
  do {
    const params = new URLSearchParams({order:'shared'});
    if (uploader) params.set('uploader_id', uploader);
    const before = page?.photos.at(-1);
    if (before) {
      params.set('before_id', before.id);
      params.set('before_at', before.createdAt);
      if (page?.orderVersion) params.set('order_version', page.orderVersion);
    }
    const result: AlbumPage = await request('room/album?' + params, {signal});
    if (page && result.orderVersion !== page.orderVersion) throw new ApiError(409);
    page = page ? {...result, photos: [...page.photos, ...result.photos]} : result;
    if (!result.photos.length) break;
  } while (page.more && page.photos.length < (query.depth ?? 0));
  return page;
}

// Reload the same amount of metadata on another device's change. Never splice
// a stale page onto the new one or resubmit a move against a different version.
export function useAlbumOrder(uploader: string, revision: number, orderRevision: number, initial?: AlbumPage) {
  const [page,setPage] = useState(initial);
  const [query,setQuery] = useState<Read | null>(initial ? null : {});
  const [failure,setFailure] = useState(false);
  const [sorting,setSorting] = useState(false);
  const [source,setSource] = useState('');
  const [pendingReset,setPendingReset] = useState<{version:string; armed:boolean}>();
  const [feedback,setFeedback] = useState('');
  const [saving,setSaving] = useState(false);
  const inFlight = useRef(false);
  const previous = useRef({revision, orderRevision});
  const receipt = useRef<AlbumOrder | null>(null);
  const loading = query !== null && !failure;
  const available = !uploader && !!page?.orderVersion && (page.photos.length > 1 || !!page.customOrder);
  const ready = available && !query && !saving;
  const confirmReset = !!pendingReset && pendingReset.version === page?.orderVersion && !!page.customOrder;
  const canReset = ready && confirmReset && pendingReset.armed;

  useEffect(() => {
    if (!pendingReset || pendingReset.armed) return;
    // The new confirmation can appear under the same finger. Bind the delay
    // to this prompt as well as its version, including cancel and reopen.
    const timer = window.setTimeout(() => {
      setPendingReset(current => current === pendingReset ? {...current, armed:true} : current);
    }, 750);
    return () => window.clearTimeout(timer);
  }, [pendingReset]);

  useLayoutEffect(() => {
    if (previous.current.revision === revision && previous.current.orderRevision === orderRevision) return;
    // A removal or reconnect invalidates the actual thumbnails immediately.
    if (previous.current.revision !== revision) setPage(undefined);
    previous.current = {revision,orderRevision};
    setSource('');
    setPendingReset(undefined);
    setFeedback('');
    // A second event may arrive after the thumbnails have been cleared.
    // Keep the requested depth, never the previous cursor or its photos.
    setQuery(current=>({depth:Math.max(current?.depth ?? 0, page?.photos.length ?? 0)}));
  }, [revision,orderRevision,page]);

  useEffect(() => {
    if (!query || saving) return;
    const controller = new AbortController();
    setFailure(false);
    const current = query;
    async function load() {
      try {
        const result = await readAlbum(uploader,current,controller.signal).catch(error => {
          if (!(error instanceof ApiError && (error.status === 409 || (error.status === 400 && current.append))) || controller.signal.aborted) throw error;
          setSource('');
          setPendingReset(undefined);
          return readAlbum(uploader,{depth:current.depth},controller.signal);
        });
        if (controller.signal.aborted) return;
        if (receipt.current) {
          const match = result.orderVersion === receipt.current.orderVersion && result.customOrder === receipt.current.customOrder;
          setFeedback(match ? result.customOrder ? '已为两个人保存顺序' : '已恢复时间顺序' : '相册有变化，请核对最新顺序。');
          receipt.current = null;
        }
        setPage(result);
        setQuery(null);
        if (!result.orderVersion || (!result.customOrder && result.photos.length < 2)) setSorting(false);
      } catch {
        if (!controller.signal.aborted) setFailure(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [query,uploader,saving]);

  function toggleSort(next: boolean) {
    receipt.current = null;
    setSorting(next);
    setSource('');
    setPendingReset(undefined);
    setFeedback('');
  }
  function changeFilter() {
    toggleSort(false);
    setPage(undefined);
    setQuery({});
  }
  async function save(change: AlbumOrderChange) {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setSource('');
    setPendingReset(undefined);
    setFeedback('');
    try {
      const saved = await request<AlbumOrder>('room/album/order', {method:'PUT',body:JSON.stringify(change)});
      if (!saved?.orderVersion || typeof saved.orderVersion !== 'string' || saved.orderVersion === change.orderVersion ||
          saved.customOrder !== !('reset' in change)) throw new Error('Invalid album order receipt');
      receipt.current = saved;
    } catch (error) {
      setFeedback(error instanceof ApiError && error.status === 409
        ? '相册有变化，请按最新顺序重新调整。' : '保存结果未确认，请核对相册顺序。');
    } finally {
      // The broadcast can arrive before the response, or be missed entirely.
      setQuery({depth:page?.photos.length});
      inFlight.current = false;
      setSaving(false);
    }
  }
  function move(id:string, targetId:string) {
    if (page?.orderVersion && id !== targetId) void save({orderVersion:page.orderVersion,id,targetId});
  }
  function pick(id:string) {
    if (!ready) return;
    setFeedback('');
    if (source && source !== id) move(source,id);
    else setSource(source ? '' : id);
  }
  return {page,setPage,setQuery,loading,failure,saving,available,ready,sorting,source,
    toggleSort,changeFilter,move,pick,confirmReset,canReset,feedback,
    requestReset:()=>{
      if (!ready || !sorting || !page?.orderVersion || !page.customOrder) return;
      toggleSort(true);
      setPendingReset({version:page.orderVersion,armed:false});
    },
    cancelReset:()=>setPendingReset(undefined),
    reset:()=>{ if (canReset) void save({orderVersion:pendingReset.version,reset:true}); },
    retry:()=>setQuery(q=>({...q})),
    more:()=>setQuery({append:page,depth:(page?.photos.length ?? 0)+1})};
}
