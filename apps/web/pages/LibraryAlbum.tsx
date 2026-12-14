import { type RefObject, useLayoutEffect, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { MAX_MOMENT_SOURCES, type AlbumPage, type AlbumPhoto, type AlbumRemovalConfirmation } from '../../../packages/contracts/album.ts';
import type { Room } from '../../../packages/contracts/chat.ts';
import { uploadBatch, removeAlbumPhoto, type AlbumDraft as Draft } from './albumTransfer.ts';
import type { ApiError } from '../api.ts';
import { useAlbumDrag } from './useAlbumDrag.ts';
import { useAlbumOrder } from './useAlbumOrder.ts';
import { Icon } from '../art.tsx';
import { useActiveAlbum } from './useActiveAlbum.ts';
import './library.css';

export function localHistoryStamp(stamp: string) {
  const local = new Date(Date.parse(stamp) + 8 * 3_600_000);
  return local.toISOString().slice(0, 16).replace('T', ' ');
}

export function MemberFilter({ room, value, onChange, disabled, label = '发送者' }: {
  room: Room; value: string; onChange(value: string): void; disabled?: boolean; label?: string;
}) {
  return <label>{label}<select disabled={disabled} value={value} onChange={e => onChange(e.target.value)}>
    <option value="">两个人</option>
    <option value={room.me.id}>我</option>
    <option value={room.peer.id}>{room.peer.name}</option>
  </select></label>;
}

export type AlbumSession = {
  uploader?: string;
  snapshot?: { revision: number; page?: AlbumPage; selecting: boolean; chosen: AlbumPhoto[] };
};
type Removal = { id: string; confirmation?: AlbumRemovalConfirmation };
type Props = {
  room: Room;
  view?(image: { src: string; activeAlbumId?:string; requestRemoval?():void }): void;
  onMemory(items: AlbumPhoto[]): void;
  revision?: number;
  orderRevision?: number;
  session?: AlbumSession;
  picker?: boolean;
  pickerLabel?: string; pickerLocked?:boolean; openSets?():void;
  intercept?: RefObject<null | (()=>boolean)>;
  leave?(): void;
};

export const albumImageUrl = (id: string) => '/api/room/album/' + id;

function uploadError(error?: ApiError) {
  if (!error) return '还未确认，请联网后重试。';
  if (error.status === 507) return '相册空间不足，可稍后重试。';
  if (error.status === 409) return '此上传已失效，请重新选图。';
  if ([400, 413, 415].includes(error.status)) return '无法读取这张图，请换一张再试。';
  return '上传失败，可重试。';
}

export function LibraryAlbum({ room, view, onMemory, revision = 0, orderRevision = 0, session, intercept, leave, picker = false, pickerLabel, pickerLocked, openSets }: Props) {
  const [uploader, setUploader] = useState(session?.uploader ?? '');
  const combined = revision + orderRevision;
  const [restored] = useState(() => session?.snapshot?.revision === combined ? session.snapshot : undefined);
  const order = useAlbumOrder(uploader,revision,orderRevision,restored?.page);
  const {page,setPage,setQuery,failure,loading,sorting,saving} = order;
  const [selecting, setSelecting] = useState(session?.snapshot?.selecting ?? picker);
  const [chosen, setChosen] = useState<AlbumPhoto[]>(session?.snapshot?.chosen ?? []);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [uploaded, setUploaded] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState<Removal>();
  const [deleting, setDeleting] = useState(false);
  const [armed, setArmed] = useState<AlbumRemovalConfirmation>();
  const confirmation = removing?.confirmation;
  useEffect(() => {
    if (!confirmation) return;
    // A second click at the same coordinates must not accept a newly shown warning.
    const timer = window.setTimeout(() => setArmed(confirmation), 750);
    return () => { window.clearTimeout(timer); setArmed(undefined); };
  }, [confirmation]);
  const [blocked, setBlocked] = useState(false);
  const [notice, setNotice] = useState('');
  const [leaving, setLeaving] = useState(false);
  useActiveAlbum(chosen.map(item=>item.id), revision, removed=>{
    setChosen(items=>items.filter(item=>!removed.has(item.id)));
    setNotice('已从选择中去掉移出相册的照片。');
  });
  const decision = useRef<HTMLElement>(null);
  const pending = drafts.length > 0;
  const uploadable = drafts.filter(draft => !draft.reselect);
  useLayoutEffect(() => {
    if (!intercept || !pending) return;
    function warn(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = true;
    }
    intercept.current = () => { setRemoving(undefined); setLeaving(true); return true; };
    window.addEventListener('beforeunload',warn);
    return () => {
      intercept.current = null;
      window.removeEventListener('beforeunload',warn);
    };
  }, [pending, intercept]);
  useLayoutEffect(() => {
    if (!pending) setLeaving(false);
    if (removing || leaving) {
      decision.current?.scrollIntoView({block:'center'});
      decision.current?.querySelector('button')?.focus({preventScroll:true});
    }
  }, [removing, leaving, pending]);

  const fileInput = useRef<HTMLInputElement>(null);
  const urls = useRef(new Set<string>());
  const uploads = useRef<AbortController>(null);
  const deletingRequest=useRef<AbortController>(null);
  const latestRevision = useRef(revision);
  // Only album metadata lives on this route. Upload files and URLs remain local.
  useLayoutEffect(() => {
    if (session && latestRevision.current === revision)
      session.snapshot = { revision: combined, page: loading || failure || saving ? undefined : page, selecting, chosen };
  }, [session, combined, revision, page, selecting, chosen, loading, failure, saving]);
  useEffect(() => {
    const previews = urls.current;
    return () => {
      uploads.current?.abort();
      deletingRequest.current?.abort();
      for (const url of previews) URL.revokeObjectURL(url);
      previews.clear();
    };
  }, []);

  useEffect(() => {
    if (latestRevision.current !== revision) setRemoving(undefined);
    latestRevision.current = revision;
  }, [revision]);
  const editable = !picker && !selecting && !pending && !uploading && !deleting && !removing && !leaving;
  const {rootRef,dragging} = useAlbumDrag({
    enabled:editable && order.ready && !order.confirmReset && !order.source,
    version:[combined,uploader,page?.orderVersion].join('/'), onMove: order.move,
  });

  function filterBy(value: string) {
    if (session) session.uploader = value;
    setUploader(value);
    setUploaded(0);
    setNotice('');
    setRemoving(undefined);
    order.changeFilter();
  }
  function chooseFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = [...event.currentTarget.files ?? []];
    event.currentTarget.value = '';
    setNotice('');
    setUploaded(0);
    const remaining = MAX_MOMENT_SOURCES - drafts.length;
    const supported = files.filter(file => !file.type || /^image\/(jpeg|png|webp)$/.test(file.type))
      .filter(file => file.size > 0 && file.size <= 10 * 1024 * 1024);
    if (files.length !== supported.length || supported.length > remaining) {
      setNotice('每次最多预览 9 张 JPEG、PNG 或 WebP 图片，单张最大 10 MiB。');
    }
    const added = supported.slice(0, remaining).map(file => {
      const src = URL.createObjectURL(file);
      urls.current.add(src);
      return { id: crypto.randomUUID(), file, src };
    });
    setDrafts(current => [...current, ...added]);
  }
  function dropDraft(draft: Draft) {
    URL.revokeObjectURL(draft.src);
    urls.current.delete(draft.src);
    setDrafts(previous => previous.filter(row => row.id !== draft.id));
  }
  async function upload(items: Draft[]) {
    if (uploads.current || deletingRequest.current) return;
    const controller = new AbortController();
    uploads.current = controller;
    setUploading(true);
    setNotice('');
    setUploaded(0);
    let count = 0;
    try {
      const result = await uploadBatch(items, controller.signal, draft => {
        count++;
        dropDraft(draft);
      }, (draft, error) => {
        setDrafts(current => current.map(item => item.id === draft.id
          ? { ...item, failed: uploadError(error), unconfirmed: !error,
              reselect: !!error && [400, 409, 413, 415].includes(error.status) } : item));
      }, blocked);
      if (controller.signal.aborted) return;
      setBlocked(result === 'denied');
      if (count) {
        setUploaded(count);
        setQuery({});
      }
    } finally {
      uploads.current = null;
      if (!controller.signal.aborted) setUploading(false);
    }
  }
  async function remove(photo: Removal) {
    if (photo.confirmation && photo.confirmation !== armed) return;
    if (uploads.current || deletingRequest.current) return;
    const controller = new AbortController();
    deletingRequest.current = controller;
    setDeleting(true);
    setUploaded(0);
    setNotice('');
    try {
      const confirmed = await removeAlbumPhoto(photo.id, controller.signal, photo.confirmation);
      if (controller.signal.aborted) return;
      if (typeof confirmed === 'object') {
        setRemoving(current => current === photo ? { id:photo.id, confirmation:confirmed } : current);
        return;
      }
      if (confirmed === 'review') {
        setRemoving(undefined);
        setNotice('移除确认已失效，请重新打开照片核对背面文字。');
        return;
      }
      if (!confirmed) {
        if (photo.confirmation) setRemoving(undefined);
        setNotice('还未确认移除，请联网后查看相册。');
        setQuery({});
        return;
      }
      setRemoving(undefined);
      setNotice('已从双人相册移除。');
      setPage(previous => previous && { ...previous, photos: previous.photos.filter(item => item.id !== photo.id) });
      setChosen(previous => previous.filter(item => item.id !== photo.id));
      setQuery({});
    } finally {
      deletingRequest.current = null;
      if (!controller.signal.aborted) setDeleting(false);
    }
  }
  function togglePhoto(photo: AlbumPhoto) {
    setChosen(items => items.some(item => item.id === photo.id) ? items.filter(item => item.id !== photo.id) :
      items.length < MAX_MOMENT_SOURCES ? [...items, photo] : items);
  }

  const months = new Map<string, AlbumPhoto[]>();
  for (const photo of page?.photos ?? []) {
    const month = page?.customOrder ? 'shared' : localHistoryStamp(photo.createdAt).slice(0, 7);
    const group = months.get(month);
    if (group) group.push(photo);
    else months.set(month, [photo]);
  }
  return <div ref={rootRef} className="nf-lib nf-lib-images" data-keep-open={saving || dragging || order.confirmReset || pending || uploading || !!removing || deleting || leaving}>
    <div className="nf-lib-album-controls">
      {!sorting && <MemberFilter disabled={saving} room={room} value={uploader} onChange={filterBy} label="上传者" />}
      <div className="nf-lib-album-actions">
        {!picker && !sorting && <button className="nf-lib-action" type="button" disabled={saving || uploading || selecting || deleting} onClick={() => fileInput.current?.click()}>上传照片</button>}
        {!picker && !sorting && <button className="nf-lib-action" type="button" disabled={saving || pending || deleting} onClick={() => { setRemoving(undefined); setSelecting(value => !value); setChosen([]); }}>
          {selecting ? '取消选择' : '选择照片'}
        </button>}
        {openSets && editable && !sorting && <button type="button" className="nf-lib-action" disabled={saving} onClick={openSets}>自定义相册</button>}
        {editable && (order.available || sorting) && <button type="button" className="nf-lib-action"
          disabled={saving} onClick={() => { setNotice(''); order.toggleSort(!sorting); }}>{sorting ? '完成排序' : '排序'}</button>}
        {sorting && page?.customOrder && !order.confirmReset && <button type="button" className="nf-lib-action"
          disabled={!order.ready} onClick={order.requestReset}>恢复时间顺序</button>}
        {sorting && order.confirmReset && <>
          <button type="button" className="nf-lib-action" onClick={order.cancelReset}>取消</button>
          <button type="button" className="nf-lib-action nf-lib-primary" disabled={!order.canReset} onClick={order.reset}>确认恢复</button>
        </>}
        {selecting && <>
          <span role="status">已选 {chosen.length}/{MAX_MOMENT_SOURCES} 张</span>
          <button className="nf-lib-action nf-lib-primary" type="button" disabled={!chosen.length || pending || pickerLocked} onClick={() => onMemory(chosen)}>
            {picker ? pickerLabel??'添加到回忆' : '写回忆'}
          </button>
        </>}
      </div>
      {editable && (order.available || sorting || order.feedback) && <p role="status" className="nf-album-order-hint">
        {order.confirmReset ? '两个人的相册都将恢复为最新上传在前。' : saving ? '正在保存顺序…' :
          dragging ? '拖到想放的位置，松手保存' : order.source ? '再点目标位置，点原图取消' :
          order.feedback || (sorting ? '依次点选照片和目标位置，也可以拖动' : '长按照片拖动排序，双方同步')}
      </p>}
    </div>
    <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" aria-label="选取相册照片" multiple hidden onChange={chooseFiles} />
    {leaving && pending && <section ref={decision} className="nf-album-preview" aria-label="离开相册确认">
      <p>还有照片未确认上传。离开会清空预览，已上传的照片会保留。</p>
      <button type="button" className="nf-lib-action" onClick={()=>setLeaving(false)}>留在相册</button>
      <button type="button" className="nf-lib-action" onClick={leave}>放弃预览并离开</button>
    </section>}
    {drafts.length > 0 && <section aria-label="上传预览" className="nf-album-preview">
      <div className="nf-album-preview-header">
        <strong>上传预览</strong>
        <button className="nf-lib-action nf-lib-primary" type="button" disabled={uploading || deleting || !uploadable.length} onClick={() => void upload(uploadable)}>
          {uploading ? '正在上传…' : blocked ? '核对身份并上传' : '确认上传'}
        </button>
      </div>
      {blocked && <p role="alert">请核对登录身份后再上传。</p>}
      <div className="album-grid nf-lib-photo-grid">
        {drafts.map(draft => <div key={draft.id} className="nf-album-tile">
          <button type="button" className="nf-lib-photo" disabled={uploading} aria-label={'预览 ' + draft.file.name} onClick={() => view?.({ src: draft.src })}>
            <img alt="待上传照片" src={draft.src} />
          </button>
          {draft.failed && <p role="alert">{draft.failed}</p>}
          {draft.failed && !blocked && !draft.reselect && <button type="button" className="nf-lib-action" disabled={uploading || deleting} onClick={() => void upload([draft])}>重试上传</button>}
          <button type="button" className="nf-lib-action" disabled={uploading} onClick={() => dropDraft(draft)}>取消此图</button>
        </div>)}
      </div>
    </section>}
    {removing && <section ref={decision} className="nf-album-preview" aria-label="确认移除照片">
      <img className="remove-preview" src={albumImageUrl(removing.id)} alt="准备移除的照片" />
      <p>{removing.confirmation
        ? '照片背面有文字。继续移除会清除双方在背面写的文字，已写入回忆的配图会保留。'
        : '移除后，双方的相册里都看不到这张照片，已经写入回忆的配图会保留。'}</p>
      <p>移除后也会退出所有自定义相册。</p>
      <button className="nf-lib-action" type="button" disabled={deleting} onClick={() => setRemoving(undefined)}>取消</button>
      <button key={removing.confirmation ? 'with-notes' : 'photo'} className="nf-lib-action nf-lib-primary" type="button"
        disabled={deleting || uploading || confirmation !== armed} onClick={() => void remove(removing)}>
        {removing.confirmation ? '确认移除并清除注记' : '确认移除'}
      </button>
    </section>}
    {uploaded > 0 && uploader === room.peer.id && <div className="nf-lib-album-actions">
      <span role="status">已上传 {uploaded} 张。当前只显示对方的照片。</span>
      <button type="button" className="nf-lib-action" onClick={() => filterBy('')}>查看全部照片</button>
    </div>}
    {notice && <p className="hint" role="status">{notice}</p>}
    {[...months].map(([month, group]) => {
      const [year, number] = month.split('-');
      return <div className="nf-lib-month" key={month}>
        <h3>{month === 'shared' ? '我们的排列' : year + ' 年 ' + Number(number) + ' 月'}</h3>
        <div className="album-grid nf-lib-photo-grid">
          {group.map(photo => {
            const src = albumImageUrl(photo.id);
            const author = photo.uploaderId === room.me.id ? '我' : room.peer.name;
            const label = author + ' · ' + localHistoryStamp(photo.createdAt);
            const picked = chosen.some(item => item.id === photo.id);
            return <div key={photo.id} className="nf-album-tile">
              <button type="button" className="nf-lib-photo" data-order-id={editable && order.available ? photo.id : undefined}
                aria-label={(sorting ? '移动图片 ' : selecting ? '选择图片 ' : '打开图片 ') + label}
                aria-pressed={sorting ? order.source === photo.id : selecting ? picked : undefined}
                disabled={sorting ? !order.ready || order.confirmReset : selecting && !picked && chosen.length >= MAX_MOMENT_SOURCES}
                onClick={() => sorting ? order.pick(photo.id) : selecting ? togglePhoto(photo) : view?.({
                  src, activeAlbumId:photo.id,
                  requestRemoval: picker || saving || uploading || deleting ? undefined : () => {
                    setNotice('');
                    setLeaving(false);
                    setRemoving({ id:photo.id });
                  },
                })}>
                <img loading="lazy" decoding="async" src={src} alt="相册照片" />
                {selecting && <span aria-hidden="true" className="nf-lib-photo-check">{picked && <Icon name="check" size={17} />}</span>}
              </button>
            </div>;
          })}
        </div>
      </div>;
    })}
    {failure ? <button type="button" className="option" onClick={order.retry}>加载失败，点击重试</button> :
      loading ? <p className="hint" role="status">正在打开相册…</p> :
      page?.more && page.photos.length > 0 ? <button type="button" className="option"
        disabled={saving} onClick={order.more}>加载更多</button> : !page?.photos.length &&
        <div className="blank"><Icon name="album" size={35} /><p>{uploader ? '这位成员还没有上传过相册照片。' : '相册还没有照片。'}</p></div>}
  </div>;
}
