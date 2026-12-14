import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { historyDate, validHistoryTime, type Message, type MessagePage, type Room } from '../../../packages/contracts/chat.ts';
import { contextRowId, type ContextTarget } from '../../../packages/contracts/context.ts';
import { request } from '../api.ts';
import { Avatar, Icon } from '../art.tsx';
import { attachmentUrl, summary } from '../messages.tsx';
import { pages } from '../navigation/pages.ts';
import { ArchiveSearchResult, SearchDates, useSearchMatches, type SearchDateSession, type SearchSession } from './ArchiveSearch.tsx';
import { localHistoryStamp, MemberFilter, type AlbumSession } from './LibraryAlbum.tsx';
import './library.css';

type LibraryPage = 'search' | 'favorites';

type Filters = {
  keyword: string;
  date: string;
  fromTime: string;
  toTime: string;
  speakerId: string;
  bodyType: string;
};

const emptyFilters: Filters = { keyword: '', date: '', fromTime: '', toTime: '', speakerId: '', bodyType: '' };

type LibrarySnapshot = {
  filters: Filters;
  results: { rows: Message[]; next: number | null } | null;
};
type SearchPosition = { query: string; target: string; offset: number; top: number };

export type LibrarySession = {
  album?: AlbumSession;
  ideas?: import('./Ideas.tsx').IdeaSession;
  treasures?: import('./Treasures.tsx').TreasureSession;
  favorites?: { revision: number; snapshot: LibrarySnapshot };
  search?: { revision: number; filters: Filters; matches: SearchSession; dates: SearchDateSession };
  searchPosition?: SearchPosition;
};

type Props = {
  page: LibraryPage;
  room: Room;
  locate(seq: number): void;
  locateSearch?(target: ContextTarget): void;
  view(image: { src: string; seq?: number; archived?: boolean }): void;
  searchRevision?: number;
  recalled: ReadonlySet<number>;
  session?: LibrarySession;
  favoriteRevision?: number;
};

function filterError({ date, fromTime, toTime }: Filters) {
  if (date.trim() && !historyDate(date.trim())) return '请输入有效的年份、年月或日期。';
  if (fromTime && !validHistoryTime(fromTime) || toTime && !validHistoryTime(toTime)) return '请输入有效的时间。';
  if (fromTime && toTime && fromTime > toTime) return '结束时间须在开始时间之后或与其相同。';
  return '';
}

function queryParams(filters: Filters) {
  const params = new URLSearchParams();
  const values = {
    q: filters.keyword.trim(),
    date: filters.date.trim(),
    from_time: filters.fromTime,
    to_time: filters.toTime,
    speaker_id: filters.speakerId,
    body_type: filters.bodyType,
  };
  for (const [name, value] of Object.entries(values)) if (value) params.set(name, value);
  return params;
}

function SearchFilters({ filters, update, room, clear, warning }: {
  filters: Filters; update(patch: Partial<Filters>): void; room: Room; clear(): void; warning: string;
}) {
  return <fieldset className="nf-lib-filters" aria-describedby="nf-lib-date-format">
    <legend>筛选条件</legend>
    <div className="nf-lib-filter-grid">
      <MemberFilter room={room} value={filters.speakerId} onChange={speakerId => update({ speakerId })} />
      <label>消息类型<select value={filters.bodyType} onChange={e => update({ bodyType: e.target.value })}>
        <option value="">全部</option><option value="text">文字</option><option value="image">图片</option>
        <option value="audio">语音</option><option value="call">通话</option>
      </select></label>
      <label className="nf-lib-date-field">日期<input value={filters.date} onChange={e => update({ date: e.target.value })}
        type="text" placeholder="如 2026-12-13" maxLength={10} autoComplete="off" aria-describedby="nf-lib-date-format" /></label>
      <label>开始时间<input type="time" value={filters.fromTime} onChange={e => update({ fromTime: e.target.value })} /></label>
      <label>结束时间<input type="time" value={filters.toTime} onChange={e => update({ toTime: e.target.value })} /></label>
    </div>
    <div className="nf-lib-filter-footer">
      <small id="nf-lib-date-format">北京时间 · 日期可填年、年月或年月日</small>
      <button className="nf-lib-action" type="button" onClick={clear}>清除筛选</button>
    </div>
    {warning && <p className="nf-lib-feedback" role="status">{warning}</p>}
  </fieldset>;
}

export function Library(props: Props) {
  if (props.page === 'search') return <LibrarySearch {...props} />;
  return <FavoriteLibrary key={props.favoriteRevision} {...props} />;
}

function MessageResult({ message: m, room, locate, preview }: {
  message: Message; room: Room; locate(seq: number, button: HTMLButtonElement): void; preview?: Props['view'];
}) {
  const src = m.attachment?.kind === 'image' ? attachmentUrl(m.attachment) : undefined;
  const result = <button type="button" className="nf-lib-result-main" data-search-target={contextRowId({kind:'message',seq:m.seq})}
    onClick={event => locate(m.seq, event.currentTarget)}>
    <Avatar id={m.speakerId} size={36} />
    <span><small>{m.speakerId === room.me.id ? '我' : room.peer.name}{m.origin === 'ai' ? ' · AI' : ''}　<time dateTime={m.createdAt}>{localHistoryStamp(m.createdAt)}</time></small>
      <b>{summary(m)}</b></span>
    {src && !preview ? <img loading="lazy" src={src} alt="消息图片" /> : <Icon name="right" size={16} />}
  </button>;
  return src && preview ? <div className="nf-lib-result-with-preview">{result}
    <button type="button" className="nf-lib-result-preview" aria-label="预览图片" onClick={() => preview({ src, seq: m.seq })}>
      <img src={src} alt="" loading="lazy" decoding="async" />
    </button>
  </div> : result;
}

function SearchBox({ keyword, favorite, change }: { keyword: string; favorite?: boolean; change(value: string): void }) {
  return <label className="finder"><Icon name="search" size={19} />
    <input type="search" aria-label="搜索关键词" placeholder={favorite ? '搜索我的收藏' : '搜索文字关键词'}
      maxLength={80} value={keyword} onChange={e => change(e.target.value)} />
  </label>;
}

function SearchMatches({ query, warning, room, locate, openContext, recalled, cache, view, onlyDate, restore }: Pick<Props, 'room' | 'locate' | 'recalled' | 'view'> & {
  query: string; warning: string; cache: SearchSession; onlyDate?: () => void;
  openContext?: (target: ContextTarget, button: HTMLButtonElement) => void;
  restore(results: HTMLDivElement): void;
}) {
  const { matches, pending, failed, more, retry, loadMore } = useSearchMatches(query, !warning, cache);
  const visible = matches.filter(row => row.kind === 'archive' || (!row.item.recalled && !recalled.has(row.item.seq)));
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pending || failed) return;
    const frame = requestAnimationFrame(() => { if (list.current) restore(list.current); });
    return () => cancelAnimationFrame(frame);
  }, [pending, failed, restore]);
  return <>
    <div className="results nf-lib-results" ref={list}>
      {visible.map(row => row.kind === 'archive'
        ? <ArchiveSearchResult key={'archive:' + row.item.id} result={row} room={room} open={src=>view({src, archived:true})}
          locate={(id, button) => openContext?.({ kind: 'archive', id }, button)} />
        : <MessageResult key={row.item.seq} message={row.item} room={room} preview={view}
          locate={(seq, button) => openContext ? openContext({ kind: 'message', seq }, button) : locate(seq)} />)}
    </div>
    {!warning && (failed ? <button type="button" className="option" onClick={retry}>加载失败，点击重试</button>
      : pending ? <p className="hint" role="status">正在查找…</p>
      : more ? <button type="button" className="option" onClick={loadMore}>加载更多</button>
      : !visible.length && <div className="blank"><Icon name={pages.search.icon} size={35} />
        <p>{query ? '没有找到相关消息。' : '还没有聊天记录。'}</p>
        {onlyDate && <><p>清除其他筛选后可再查看这一天。</p>
          <button type="button" className="nf-lib-action nf-lib-only-date" onClick={onlyDate}>只按日期查看</button></>}
      </div>)}
  </>;
}

function LibrarySearch({ room, locate, locateSearch, view, recalled, session, searchRevision = 0 }: Props) {
  const [filters, setFilters] = useState(() => session?.search?.filters ?? emptyFilters);
  const position = useRef(session?.searchPosition);
  // Keep the active inputs mounted. Only data and paging belong to a revision.
  const { cache, dateCache } = useMemo<{ cache: SearchSession; dateCache: SearchDateSession }>(() => {
    const saved = session?.search;
    if (saved?.revision === searchRevision) return { cache: saved.matches, dateCache: saved.dates };
    // Retain how far the user read, without showing any rows from the old revision.
    return { cache: { query: saved?.matches.query, depth: saved?.matches.depth }, dateCache: {} };
  }, [session, searchRevision]);
  const [revision, setRevision] = useState(0);
  const warning = filterError(filters);
  const query = queryParams(filters).toString();
  const dateKey = `${searchRevision}:${revision}`;
  const [settledDates, setSettledDates] = useState<string>();
  const datesSettled = useCallback(() => setSettledDates(dateKey), [dateKey]);
  const { date, ...otherFilters } = filters;
  const hasOtherFilters = Object.values(otherFilters).some(value => value.trim());

  useLayoutEffect(() => { if (session) session.search = { revision: searchRevision, filters, matches: cache, dates: dateCache }; }, [session, searchRevision, filters, cache, dateCache]);
  useLayoutEffect(() => { if (session) session.searchPosition = undefined; }, [session]);
  function update(patch: Partial<Filters>) {
    position.current = undefined;
    setFilters(previous => ({ ...previous, ...patch }));
  }
  function refresh() {
    position.current = undefined;
    cache.query = undefined;
    cache.results = undefined;
    cache.depth = undefined;
    dateCache.dates = undefined;
    setRevision(current => current + 1);
  }
  function openContext(target: ContextTarget, button: HTMLButtonElement) {
    const scroll = button.closest<HTMLElement>('.page-scroll');
    if (session && scroll) session.searchPosition = {
      query, target: contextRowId(target), top: scroll.scrollTop,
      offset: button.getBoundingClientRect().top - scroll.getBoundingClientRect().top,
    };
    locateSearch?.(target);
  }
  const restore = useCallback((results: HTMLDivElement) => {
    const saved = position.current;
    // A late date strip changes the result positions even after their fetch completes.
    if (!saved || saved.query !== query || settledDates !== dateKey) return;
    const scroll = results.closest<HTMLElement>('.page-scroll');
    if (!scroll) return;
    position.current = undefined;
    const target = results.querySelector<HTMLButtonElement>(`[data-search-target="${saved.target}"]`);
    if (!target) {
      scroll.scrollTop = saved.top;
      return;
    }
    scroll.scrollTop += target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - saved.offset;
    if (document.activeElement === scroll || document.activeElement === document.body) target.focus({preventScroll:true});
  }, [query, dateKey, settledDates]);

  return <div className="nf-lib nf-lib-search" onWheel={() => { position.current = undefined; }}
    onTouchMove={() => { position.current = undefined; }} onFocusCapture={event => {
      if (event.target.matches('input,select,textarea')) position.current = undefined;
    }}>
    <SearchDates key={dateKey} selected={date.trim()} choose={date => update({ date })} cache={dateCache} onSettled={datesSettled} />
    <div className="nf-lib-search-controls">
      <SearchBox keyword={filters.keyword} change={keyword => update({ keyword })} />
      <button type="button" className="nf-lib-action" onClick={refresh}>刷新搜索</button>
    </div>
    <SearchFilters filters={filters} room={room} warning={warning} update={update} clear={() => update(emptyFilters)} />
    <SearchMatches view={view} key={`${dateKey}:${query}`} query={query} warning={warning} room={room} locate={locate}
      openContext={locateSearch ? openContext : undefined} recalled={recalled} cache={cache} restore={restore}
      onlyDate={date.trim() && hasOtherFilters ? () => update({ ...emptyFilters, date }) : undefined} />
  </div>;
}

function FavoriteLibrary({ room, locate, recalled, session, favoriteRevision = 0 }: Props) {
  // Reuse pages on back only. A favorite event or reconnect requires a fresh query.
  const [snapshot, setSnapshot] = useState<LibrarySnapshot>(() => {
    const saved = session?.favorites;
    return saved?.revision === favoriteRevision ? saved.snapshot :
      { filters: saved?.snapshot.filters ?? emptyFilters, results: null };
  });
  useLayoutEffect(() => {
    if (session) session.favorites = { revision: favoriteRevision, snapshot };
  }, [session, favoriteRevision, snapshot]);
  const [pending, setPending] = useState<{ before: number | null } | null>(snapshot.results ? null : { before: null });
  const [failed, setFailed] = useState(false);
  const { filters, results } = snapshot;
  const warning = filterError(filters);
  const params = queryParams(filters);
  params.set('filter', 'favorites');
  const query = params.toString();

  useEffect(() => {
    if (!pending || warning) return;
    const controller = new AbortController();
    const params = new URLSearchParams(query);
    if (pending.before !== null) params.set('before_seq', String(pending.before));
    const delay = setTimeout(() => {
      void request<MessagePage>('room/messages?' + params, { signal: controller.signal }).then(data => {
        if (controller.signal.aborted) return;
        const rows = data.messages.slice().reverse();
        // Advance using the server page even if all of its messages were just withdrawn.
        const next = data.more ? rows.at(-1)?.seq ?? null : null;
        setSnapshot(prev => prev.filters !== filters ? prev : {
          ...prev,
          results: { rows: [...(pending.before === null ? [] : prev.results?.rows ?? []), ...rows], next },
        });
        setPending(current => current === pending ? null : current);
      }).catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    }, filters.keyword.trim() ? 200 : 0);
    return () => { controller.abort(); clearTimeout(delay); };
  }, [filters, pending, query, warning]);

  function update(patch: Partial<Filters>) {
    setSnapshot(prev => ({ ...prev, filters: { ...prev.filters, ...patch }, results: null }));
    setFailed(false);
    setPending({ before: null });
  }
  const visible = results?.rows.filter(message => !message.recalled && !recalled.has(message.seq)) ?? [];
  const filtered = Object.values(filters).some(value => value.trim());
  const empty = filtered ? '没有找到相关消息。' : '点一下消息，就能把喜欢的话收藏在这里。';
  const next = results?.next;
  return <div className="nf-lib nf-lib-favorites">
    <SearchBox keyword={filters.keyword} favorite change={keyword => update({ keyword })} />
    <p className="hint">收藏仅自己可见，点开可回到原消息。</p>
    <div className="results nf-lib-results">
      {visible.map(message => <MessageResult key={message.seq} message={message} room={room} locate={locate} />)}
    </div>
    {!warning && (failed ? <button type="button" className="option" onClick={() => {
      if (!pending) return;
      setFailed(false);
      setPending({ before: pending.before });
    }}>加载失败，点击重试</button> : pending ? <p className="hint" role="status">正在查找…</p> :
      next !== null && next !== undefined ? <button type="button" className="option"
        onClick={() => setPending({ before: next })}>加载更多</button> : !visible.length &&
        <div className="blank"><Icon name={pages.favorites.icon} size={35} /><p>{empty}</p></div>)}
  </div>;
}
