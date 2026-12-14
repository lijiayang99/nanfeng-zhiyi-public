import { useLayoutEffect, type RefObject, useRef, useState, type FormEvent } from 'react';
import {
  localCalendarDate, MOMENT_BODY_LIMIT, MOMENT_LIMIT, MOMENT_TITLE_LIMIT, momentCountdown, parseMoment,
  type Moment, type MomentInput, type MemoryDay,
} from '../../packages/contracts/moments.ts';
import { Icon } from './art.tsx';
import { PhotoFeed } from './pages/PhotoFeed.tsx';
import { DayLinks } from './pages/MemoryDay.tsx';
import type { Room, Message } from '../../packages/contracts/chat.ts';
import { MAX_MOMENT_SOURCES, type AlbumPhoto } from '../../packages/contracts/album.ts';
import { albumImageUrl, LibraryAlbum } from './pages/LibraryAlbum.tsx';
import { useActiveAlbum } from './pages/useActiveAlbum.ts';
import { AnniversaryDates, LunarDate } from './pages/AnniversaryDate.tsx';
import { PerspectivePanel } from './pages/PerspectivePanel.tsx';
import { SharedWishes, type SaveWish, type WishSession } from './pages/SharedWishes.tsx';
import { validWishText, type Wish } from '../../packages/contracts/wishes.ts';
import { ApiError, request } from './api.ts';
import './moments.css';
type Source=NonNullable<Moment['sources']>[number];
function toSource(m:Message):Source { return {seq:m.seq,photo:m.attachment?.kind==='image'?m.attachment.id:null}; }
function Thumbnail({link}:{link:Source}){
  return link.photo?<img loading="lazy" alt="回忆配图" src={'/api/room/attachments/'+link.photo}/>:<span>原消息</span>;
}
function AlbumThumbnail({ id }: { id: string }) {
  return <img loading="lazy" alt="相册回忆配图" src={albumImageUrl(id)} />;
}

type Screen = 'list' | 'detail' | 'editor' | 'picker';
export type JournalSession = {
  kind?: Moment['kind'] | 'wish';
  photoFeed?:boolean;
  detail?: string;
  positions?: Partial<Record<Screen, {top:number; key:string}>>;
  days?: Map<string, MemoryDay>;
  wishes?: WishSession;
};

type MomentsProps = {
  items: Moment[];
  initialSources: Message[];
  initialAlbumPhotos: AlbumPhoto[];
  albumRevision?: number;
  viewAlbum?(image: { src: string; storyId?:string }): void;
  room:Room;
  intercept:RefObject<null | (()=>boolean)>;
  journal:JournalSession;
  body:RefObject<HTMLDivElement|null>;
  locate(seq: number): void;
  recalled: ReadonlySet<number>;
  save(item: MomentInput, creationId?: string): Promise<true | string>;
  remove(item: Moment): Promise<true | string>;
  busy: boolean;
  perspectiveRevision: number;
  wishRevision: number;
  saveWish: SaveWish;
  onExit(): void;
};

const format = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });

function CalendarDate({ date }: { date: string }) {
  return <time dateTime={date}>{format.format(new Date(date))}</time>;
}

export function Moments({ room, body, initialSources, initialAlbumPhotos, albumRevision, viewAlbum, intercept, journal, items, locate, recalled, save, remove, busy, perspectiveRevision, wishRevision, saveWish, onExit }: MomentsProps) {
  const [kind, setKind] = useState<NonNullable<JournalSession['kind']>>(journal.kind??'day');
  const [feed,setFeed]=useState(!!journal.photoFeed);
  function toggleFeed(value:boolean){journal.photoFeed=value;setFeed(value);}
  const originalStamp = initialSources[0]?.createdAt ?? initialAlbumPhotos[0]?.createdAt;
  const [draft, setDraft] = useState<MomentInput | null>(()=>originalStamp?{
    kind:'memory',date:new Date(Date.parse(originalStamp)+8*3600000).toISOString().slice(0,10),
    title:'',body:'',shareAI:false
  }:null);
  const [recording, setRecording] = useState<{ wish: Wish; id: string }>();
  const [recordUpdate, setRecordUpdate] = useState<Wish>();
  const [links,changeLinks]=useState<Source[]>(()=>initialSources.map(toSource));
  const [albumLinks, changeAlbumLinks] = useState(() => initialAlbumPhotos.map(item => item.id));
  const attached=links.filter(s=>!recalled.has(s.seq));
  const [picking,pick]=useState(false);
  const [detail,showDetail]=useState<string|undefined>(journal.detail);
  const perspectiveGuard = useRef<(() => boolean) | null>(null);
  const perspectiveKeep = useRef(false);
  const wishGuard = useRef<((destination: 'back' | 'tab') => boolean) | null>(null);
  const screen:Screen = picking ? 'picker' : draft ? 'editor' : detail ? 'detail' : 'list';
  const previous = useRef(screen);
  const positions = journal.positions ??= {};
  const dayCache = journal.days ??= new Map<string, MemoryDay>();
  const wishes = journal.wishes ??= {};
  function remember(key:string) {
    positions[screen] = {top:body.current?.scrollTop ?? 0, key};
  }
  // These subpages share one history entry. The outer navigator handles remounts.
  useLayoutEffect(()=>{
    if (previous.current === screen) return;
    previous.current = screen;
    const el = body.current;
    if (!el) return;
    const saved = positions[screen];
    delete positions[screen];
    el.scrollTop = saved?.top ?? 0;
    const trigger = saved && [...el.querySelectorAll<HTMLElement>('[data-story-key]')]
      .find(button=>button.dataset.storyKey===saved.key && !button.matches(':disabled'));
    (trigger ?? el).focus({preventScroll:true});
  },[body,screen,positions]);
  function inspect(id?:string){
    if (!id && detail && perspectiveGuard.current?.()) return;
    if (id) remember(id);
    journal.detail=id;
    showDetail(id);
  }
  function locateFromDetail(seq: number) {
    if (!perspectiveGuard.current?.()) locate(seq);
  }
  function addPhotos(photos: AlbumPhoto[]) {
    const merged = [...new Set([...albumLinks, ...photos.map(photo => photo.id)])];
    if (merged.length + attached.length > MAX_MOMENT_SOURCES) {
      setNotice('每条回忆最多关联 9 项，请减少选择。');
      return;
    }
    changeAlbumLinks(merged);
    pick(false);
    setNotice('');
  }
  const [deleting, setDeleting] = useState<Moment | null>(null);
  const [notice, setNotice] = useState('');
  // Existing references on this story survive album removal. New links require membership.
  const retained = draft?.id ? items.find(item=>item.id===draft.id)?.albumPhotoIds : undefined;
  useActiveAlbum(draft ? albumLinks.filter(id=>!retained?.includes(id)) : [], albumRevision, removed=>{
    changeAlbumLinks(ids=>ids.filter(id=>!removed.has(id)));
    setNotice('已去掉移出相册的配图，其余内容已保留。');
  });
  useLayoutEffect(()=>{
    if (detail && !perspectiveKeep.current && !items.some(item=>item.id===detail && item.kind==='memory')) {
      journal.detail=undefined;
      showDetail(undefined);
      setDeleting(null);
    }
  }, [items,detail,journal]);
  const creationId = useRef<string | undefined>(undefined);
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const disabled = busy || pending;
  useLayoutEffect(()=>{
    intercept.current=()=>{
      if(pending)return true;
      if(picking){pick(false);setNotice('');return true;}
      if(draft) {
        if(confirm('放弃这次未保存的编辑？'))closeDraft();
        return true;
      }
      if(detail){inspect();return true;}
      if(kind==='wish' && wishGuard.current?.('back'))return true;
      return false;
    };
    return ()=>{intercept.current=null;};
  },[intercept,pending,picking,draft,detail,kind]);
  const isDay = kind === 'day';
  const isWish = kind === 'wish';
  const today = new Date();
  const days = items.filter(item => item.kind === 'day').map(item => ({ item, ...momentCountdown(item.date, today) }))
    .sort((a, b) => a.days - b.days || a.item.title.localeCompare(b.item.title, 'zh-CN'));
  const memories = items.filter(item => item.kind === 'memory').sort((a, b) => b.date.localeCompare(a.date));
  const next = days[0];
  const atLimit = items.length >= MOMENT_LIMIT;

  function closeDraft() {
    setDraft(null);
    setRecording(undefined);
    setRecordUpdate(undefined);
    setNotice('');
  }

  function openDraft(item?: Moment) {
    if (detail && perspectiveGuard.current?.()) return;
    creationId.current = undefined;
    setRecording(undefined);
    remember(item ? 'edit-'+item.id : 'new');
    setNotice('');
    setDeleting(null);
    changeLinks(item?.sources??[]);
    changeAlbumLinks(item?.albumPhotoIds ?? []);
    setDraft(item ?? { kind: isDay ? 'day' : 'memory', date: localCalendarDate(today), title: '', body: '', shareAI: false });
  }

  function switchKind(nextKind: NonNullable<JournalSession['kind']>) {
    if (kind === nextKind || wishGuard.current?.('tab')) return;
    journal.kind=nextKind;inspect();setKind(nextKind);
    setNotice('');
    setDeleting(null);
  }

  function recordWish(wish: Wish) {
    if (!wish.completedOn || wish.memoryId) return;
    remember(wish.id);
    setNotice('');
    changeLinks([]);
    changeAlbumLinks([]);
    setRecording({ wish, id: crypto.randomUUID() });
    setRecordUpdate(undefined);
    setDraft({ kind:'memory', date:wish.completedOn, title:wish.title, body:'', shareAI:false });
  }

  async function write(action: () => Promise<true | string>, done: () => void) {
    if (busy || saving.current) return;
    saving.current = true;
    setPending(true);
    setNotice('');
    try {
      const result = await action();
      if (result === true) done();
      else setNotice(result);
    } catch {
      setNotice('暂时无法确认更改，请核对最新记录。');
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const photos = albumLinks.length || draft?.albumPhotoIds?.length ? { albumPhotoIds: albumLinks } : {};
    const value=parseMoment(draft?.kind==='memory'?{...draft,...photos,sourceSeqs:attached.map(s=>s.seq)}:draft);
    if (!value || recordUpdate) return;
    if (recording) {
      if (!validWishText(value.title) || !validWishText(value.body)) return;
      void write(async () => {
        const result = await saveWish({ action: 'record', id: recording.wish.id, revision: recording.wish.revision,
          recordingId: recording.id, date: value.date, title: value.title, body: value.body, albumPhotoIds: value.albumPhotoIds });
        if (typeof result === 'string') return result;
        const saved = result.wish;
        if (!saved?.memoryId || saved.id !== recording.wish.id) return '暂时无法确认，草稿仍在本页。';
        if (wishes.items) wishes.items = wishes.items.map(wish => wish.id === saved.id && wish.revision < saved.revision ? saved : wish);
        return true;
      }, () => { closeDraft(); setNotice('已写成共同回忆。'); });
      return;
    }
    const id = value.id ? undefined : (creationId.current ??= crypto.randomUUID());
    void write(() => save(value, id), () => {
      if(value.kind==='memory'&&!value.albumPhotoIds?.length)toggleFeed(false);
      setDraft(null);
    });
  }

  function verifyRecording() {
    if (!recording) return;
    void write(async () => {
      const list = await request<Wish[]>('room/wishes').catch(error => {
        if (error instanceof ApiError && error.status === 401) onExit();
        throw error;
      });
      const fresh = list.find(wish => wish.id === recording.wish.id);
      wishes.items = list;
      if (fresh?.memoryId) return '这条心愿已有共同回忆。可以先复制草稿，再返回查看。';
      if (!fresh?.completedOn) return '这条心愿已移除或改为未完成。可以先复制草稿，再返回。';
      if (fresh.revision === recording.wish.revision) return '已核对心愿，可按原草稿重试。';
      setRecordUpdate(fresh);
      return '心愿已更新，请核对后再继续。';
    }, () => {});
  }

  function actions(item: Moment) {
    if (deleting?.id === item.id) {
      return <div className="moments-confirm" role="group" aria-label="确认删除记录">
        <p>删除后，两个人的时光簿都会移除这条记录。</p>
        <div className="moments-actions">
          <button type="button" disabled={disabled} onClick={() => setDeleting(null)}>取消</button>
          <button type="button" className="moments-danger" disabled={disabled}
            onClick={() => void write(() => remove(deleting), () => setDeleting(null))}>确认删除</button>
        </div>
      </div>;
    }
    return <div className="moments-actions">
      <button type="button" disabled={disabled} data-story-key={'edit-'+item.id} aria-label={'编辑 ' + item.title} onClick={() => openDraft(item)}>编辑</button>
      <button type="button" disabled={disabled} aria-label={'删除 ' + item.title}
        onClick={() => { if (!detail || !perspectiveGuard.current?.()) { setNotice(''); setDeleting(item); } }}>删除</button>
    </div>;
  }

  if (picking) return <div className="story-picker" data-keep-open={true}>
    <button className="option" onClick={()=>{pick(false);setNotice('');}}>取消选图</button>
    <p className="hint">选择照片后点「添加到回忆」回到原稿，已有配图会保留。</p>
    {notice&&<p role="alert">{notice}</p>}
    <LibraryAlbum picker room={room} revision={albumRevision} onMemory={addPhotos} />
  </div>;
  if (draft) {
    const category = draft.kind === 'day' ? '纪念日' : '回忆';
    const titleCount = draft.title.trim().length;
    const bodyCount = draft.body.trim().length;
    const titleInvalid = !!recording && !validWishText(draft.title);
    const bodyInvalid = !!recording && !validWishText(draft.body);
    return <form className="moments moments-editor" data-keep-open={true} onSubmit={submit}>
      <h3>{recording ? '把心愿写成回忆' : (draft.id ? '编辑' : '新建') + category}</h3>
      <fieldset disabled={disabled}>
        <label>标题
          <input required maxLength={recording ? undefined : MOMENT_TITLE_LIMIT} value={draft.title}
            aria-invalid={recording ? titleInvalid || titleCount > MOMENT_TITLE_LIMIT : undefined}
            placeholder={draft.kind === 'day' ? '例如，第一次相遇' : '例如，那次雨中散步'}
            onChange={event => setDraft({ ...draft, title: event.target.value })} />
        </label>
        {recording && <small>{titleCount} / {MOMENT_TITLE_LIMIT}{titleCount > MOMENT_TITLE_LIMIT && ' · 标题超出上限'}{titleInvalid && ' · 标题有不完整的字符'}</small>}
        <label>日期
          <input type="date" aria-label="日期" required min="1900-01-01" max="2199-12-31" value={draft.date}
            onChange={event => setDraft({ ...draft, date: event.target.value })} />
          {draft.kind === 'day' && <LunarDate date={draft.date} announce />}
        </label>
        <label>{draft.kind === 'day' ? '备注（选填）' : '回忆（选填）'}
          <textarea rows={4} maxLength={recording ? undefined : MOMENT_BODY_LIMIT} value={draft.body}
            aria-invalid={recording ? bodyInvalid || bodyCount > MOMENT_BODY_LIMIT : undefined}
            placeholder={draft.kind === 'day' ? undefined : '那天有什么，值得留到以后再想起？'}
            onChange={event => setDraft({ ...draft, body: event.target.value })} />
        </label>
        {recording && <small>{bodyCount} / {MOMENT_BODY_LIMIT}{bodyCount > MOMENT_BODY_LIMIT && ' · 正文超出上限'}{bodyInvalid && ' · 正文有不完整的字符'}</small>}
        {draft.kind==='memory' && <div className="story-links">
          <button type="button" className="option" disabled={attached.length+albumLinks.length>=MAX_MOMENT_SOURCES} data-story-key="pick" onClick={()=>{remember('pick');pick(true);}}>从双人相册选图</button>
          <small>最多关联 9 项，首张照片作封面。原消息撤回后，关联随即消失。</small>
          <div className="story-photos">{attached.map((link,i)=><div key={link.seq}>
            <Thumbnail link={link}/>
            {i>0 && <button type="button" onClick={()=>changeLinks([link,...attached.filter(x=>x!==link)])}>置顶</button>}
            <button type="button" aria-label={'移除关联'+(i+1)} onClick={()=>changeLinks(attached.filter(x=>x!==link))}>移除</button>
          </div>)}
          {albumLinks.map((id, i) => <div key={id}>
            <AlbumThumbnail id={id} />
            {i>0 && <button type="button" onClick={()=>changeAlbumLinks([id,...albumLinks.filter(value=>value!==id)])}>置顶</button>}
            <button type="button" aria-label={'移除相册关联'+(i+1)} onClick={()=>changeAlbumLinks(albumLinks.filter(value=>value!==id))}>移除</button>
          </div>)}</div>
        </div>}
        {draft.kind === 'memory' && !recording && <label className="moments-share">
          <input type="checkbox" checked={draft.shareAI} onChange={event => setDraft({ ...draft, shareAI: event.target.checked })} />
          <span>让小灯记住这段回忆<small>只允许参考回忆文字，不包含配图和关联的原消息。</small></span>
        </label>}
      </fieldset>
      {notice && <p className="moments-notice" role="alert">{notice}</p>}
      {notice && recording && !recordUpdate && <button type="button" className="option" disabled={disabled} onClick={verifyRecording}>核对最新心愿</button>}
      {recordUpdate && recording && <div className="wish-conflict" role="group" aria-label="核对最新心愿">
        <p>标题：{recordUpdate.title}</p>
        <p>备注：{recordUpdate.note || '无备注'}</p>
        <p>完成日：{recordUpdate.completedOn}</p>
        <button type="button" className="option" disabled={disabled} onClick={() => {
          setRecording({ ...recording, wish: recordUpdate });
          setRecordUpdate(undefined);
          setNotice('已选用最新心愿，保留原回忆草稿。');
        }}>按最新心愿继续，保留回忆草稿</button>
      </div>}
      <div className="moments-edit-actions">
        <button type="button" className="option" disabled={disabled}
          onClick={() => { if(confirm('放弃这次未保存的编辑？'))closeDraft(); }}>取消</button>
        <button type="submit" className="primary" disabled={disabled || !parseMoment(draft) || !!recordUpdate || titleInvalid || bodyInvalid}>保存{category}</button>
      </div>
    </form>;
  }

  const selected = memories.find(m => m.id === detail);
  if (detail && (selected || perspectiveKeep.current)) return <article className="moments story-detail" data-keep-open={pending || !!deleting}>
    <button className="option" onClick={()=>inspect()}>{isWish ? '返回共同心愿' : feed?'返回图文动态':'返回时间轴'}</button>
    {selected ? <>
      <CalendarDate date={selected.date}/><h2>{selected.title}</h2>
      <p className="moments-body">{selected.body}</p>
      {selected.sources?.filter(x=>!recalled.has(x.seq)).map(x=><button className="story-source" key={x.seq}
        onClick={()=>locateFromDetail(x.seq)}><Thumbnail link={x}/>查看原消息 <Icon name="right" size={15}/></button>)}
      {selected.albumPhotoIds?.map(id => <button className="story-source" key={id}
        onClick={() => viewAlbum?.({ src: albumImageUrl(id), storyId:selected.id })}><AlbumThumbnail id={id} />查看配图 <Icon name="right" size={15}/></button>)}
      <DayLinks cache={dayCache} recalls={recalled.size} key={selected.revision+'-'+recalled.size} item={selected} locate={locateFromDetail}/>
    </> : <p role="status">这条回忆已删除或改为纪念日。</p>}
    <PerspectivePanel key={detail} id={detail} revision={perspectiveRevision} peerName={room.peer.name} memberId={room.me.id}
      removed={!selected} guard={perspectiveGuard} keep={perspectiveKeep} onExit={onExit} />
    {selected && actions(selected)}
    {notice&&<p role="alert">{notice}</p>}
  </article>;
  return <div className="moments" data-keep-open={pending || !!deleting} aria-busy={disabled}>
    <div className="moments-tabs has-wishes" role="group" aria-label="时光簿分类">
      <button type="button" aria-pressed={isDay} onClick={() => switchKind('day')}>
        <Icon name="heart" size={17} />纪念日
      </button>
      <button type="button" aria-pressed={kind==='memory'} onClick={() => switchKind('memory')}>
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 6.5A8 8 0 0 0 3 5v13a8 8 0 0 1 9 1.5 8 8 0 0 1 9-1.5V5a8 8 0 0 0-9 1.5Zm0 0v13"/>
        </svg>共同回忆
      </button>
      <button type="button" aria-pressed={isWish} onClick={() => switchKind('wish')}><Icon name="send" size={17}/>共同心愿</button>
    </div>
    {isWish ? <>
      {notice && <p role="status">{notice}</p>}
      <SharedWishes session={wishes} revision={wishRevision} memoryIds={new Set(memories.map(item => item.id))} body={body}
        guard={wishGuard} onExit={onExit} save={saveWish} record={recordWish} openMemory={wish => {
          if (!wish.memoryId) return;
          remember(wish.id);
          journal.detail=wish.memoryId;
          showDetail(wish.memoryId);
          setNotice('');
        }} />
    </> : <>
    {isDay && next && <div className="moments-next">
      <div>
        <small>{next.days === 0 ? '今天是纪念日' : '最近的纪念日'}</small>
        <strong>{next.item.title}</strong>
        <AnniversaryDates date={next.nextDate} />
      </div>
      {next.days === 0 ? <span>就是今天</span> : <span>还有 <b>{next.days}</b> 天</span>}
    </div>}
    <div className="moments-toolbar">
      <h3>{isDay ? '值得记住的日子' : '一起经历的故事'}</h3>
      <button type="button" className="option" data-story-key="new" disabled={disabled || atLimit} onClick={() => openDraft()}>
        {isDay ? '添加纪念日' : '写下回忆'}
      </button>
    </div>
    {notice && <p className="moments-notice" role="alert">{notice}</p>}
    {atLimit && <p className="moments-limit">时光簿已写满 {MOMENT_LIMIT} 条。</p>}
    {!isDay && <div className="feed-toggle" role="group" aria-label="回忆浏览方式">
      <button type="button" aria-pressed={!feed} onClick={()=>toggleFeed(false)}>时间轴</button>
      <button type="button" aria-pressed={feed} onClick={()=>toggleFeed(true)}>图文动态</button>
    </div>}
    {isDay ? <div className="moments-list">
      {days.map(({ item, days: remaining }) => <article key={item.id} className="moments-card">
        <div className="moments-card-title">
          <h4>{item.title}</h4>
          <span>{remaining === 0 ? '今天' : '还有 ' + remaining + ' 天'}</span>
        </div>
        <p className="moments-date">起始日期 <AnniversaryDates date={item.date} /></p>
        {item.body && <p className="moments-body">{item.body}</p>}
        {actions(item)}
      </article>)}
      {!days.length && <p className="moments-empty">{busy ? '正在打开时光簿…' : '第一次见面，第一次出游，想再庆祝的日子都可以记在这里。'}</p>}
    </div> : feed ? <PhotoFeed memories={memories} open={inspect} view={viewAlbum}/> : <div className="moments-list">
      {memories.map(item => <article key={item.id} className="moments-card moments-memory">
        <div className="moments-date">
          <CalendarDate date={item.date} />
          {item.shareAI && <span className="moments-shared"><Icon name="lamp" size={16} />小灯可参考</span>}
        </div>
        <button className="story-open" data-story-key={item.id} onClick={()=>inspect(item.id)}>
          <MemoryCover item={item} recalled={recalled} />
          <h4>{item.title}</h4><small>读这段故事　›</small>
        </button>
        <DayLinks cache={dayCache} recalls={recalled.size} key={item.revision + '-' + recalled.size} item={item} locate={locate} />
        {item.body && <p className="moments-body">{item.body}</p>}
        {actions(item)}
      </article>)}
      {!memories.length && <p className="moments-empty">{busy ? '正在打开时光簿…' : '没有照片也可以。写几句，留住你们一起度过的那一天。'}</p>}
    </div>}
    </>}
  </div>;
}

function MemoryCover({ item, recalled }: { item: Moment; recalled: ReadonlySet<number> }) {
  const source = item.sources?.find(link => link.photo && !recalled.has(link.seq));
  if (source) return <Thumbnail link={source} />;
  const id = item.albumPhotoIds?.[0];
  return id ? <AlbumThumbnail id={id} /> : null;
}
