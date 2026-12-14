import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { ArchiveEntry, ArchivePage } from '../../../packages/contracts/archive.ts';
import type { Message, MessagePage, Room } from '../../../packages/contracts/chat.ts';
import { contextRowId } from '../../../packages/contracts/context.ts';
import { ApiError, request } from '../api.ts';
import { Avatar, Icon } from '../art.tsx';
import { localHistoryStamp } from './LibraryAlbum.tsx';

type ArchiveMatch = { at: number; kind: 'archive'; item: Omit<ArchiveEntry, 'image'> & { image: Blob | null } };
type LiveMatch = { at: number; kind: 'live'; item: Message };
type SearchMatch = ArchiveMatch | LiveMatch;
type MatchPage<T> = { rows: T[]; next: T | null };
type LoadedMatches<T> = MatchPage<T> & { pages: number };
type SearchResults = { live: LoadedMatches<LiveMatch>; archive: LoadedMatches<ArchiveMatch> };
export type SearchSession = { query?: string; results?: SearchResults; depth?: { live: number; archive: number } };
type Load = 'first' | SearchMatch['kind'];

function archiveImage(input: string | null) {
  if (!input?.startsWith('iVBORw0KGgo')) return null;
  try {
    const binary = atob(input);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: 'image/png' });
  } catch { return null; }
}

async function livePage(query: string, signal: AbortSignal, before?: LiveMatch): Promise<MatchPage<LiveMatch>> {
  const params = new URLSearchParams(query);
  params.set('filter', 'search');
  if (before) params.set('before_seq', String(before.item.seq));
  const data = await request<MessagePage>('room/messages?' + params, { signal });
  const rows = data.messages.map(item => ({ kind: 'live' as const, at: Date.parse(item.createdAt), item }));
  return { rows, next: data.more ? rows[0] ?? null : null };
}

async function archivePage(query: string, signal: AbortSignal, before?: ArchiveMatch): Promise<MatchPage<ArchiveMatch>> {
  const params = new URLSearchParams(query);
  if (before) {
    params.set('before_at', String(before.at));
    params.set('before_ordinal', String(before.item.ordinal));
    params.set('before_id', before.item.id);
  }
  try {
    const data = await request<ArchivePage>('room/archive/search?' + params, { signal });
    const rows = data.entries.map(entry => ({
      kind: 'archive' as const, at: entry.at, item: { ...entry, image: archiveImage(entry.image) },
    }));
    return { rows, next: data.more ? rows.at(-1) ?? null : null };
  } catch (error) {
    if (!before && error instanceof ApiError && error.status === 404) return { rows: [], next: null };
    throw error;
  }
}

async function readDepth<T>(read: (before?: T) => Promise<MatchPage<T>>, depth: number, signal: AbortSignal): Promise<LoadedMatches<T>> {
  let page = await read();
  const rows = [...page.rows];
  let pages = 1;
  while (pages < depth && page.next && !signal.aborted) {
    page = await read(page.next);
    rows.push(...page.rows);
    pages++;
  }
  return { rows, next: page.next, pages };
}

function compareMatches(a: SearchMatch, b: SearchMatch) {
  if (a.at !== b.at) return b.at - a.at;
  if (a.kind === 'live') return b.kind === 'live' ? b.item.seq - a.item.seq : -1;
  if (b.kind === 'live') return 1;
  return b.item.ordinal - a.item.ordinal || (a.item.id < b.item.id ? 1 : a.item.id > b.item.id ? -1 : 0);
}

function earlierPage(results?: SearchResults) {
  const live = results?.live.next;
  const archive = results?.archive.next;
  if (live && archive) return compareMatches(live, archive) <= 0 ? live : archive;
  return live ?? archive;
}

export function useSearchMatches(query: string, allowed: boolean, cache?: SearchSession) {
  const [results, setResults] = useState(() => cache?.query === query ? cache.results : undefined);
  const [depth] = useState(() => cache?.query === query ? cache.depth : undefined);
  const [pending, setPending] = useState<{ kind: Load } | null>(() => results ? null : { kind: 'first' });
  const [failed, setFailed] = useState(false);
  const cutoff = earlierPage(results);
  const matches = useMemo(() => {
    if (!results) return [];
    // An unread page can still have matches newer than the tail of the other
    // stream. Release only the prefix covered by both cursors.
    return [...results.live.rows, ...results.archive.rows]
      .filter(row => !cutoff || compareMatches(row, cutoff) <= 0).sort(compareMatches);
  }, [results, cutoff]);

  useLayoutEffect(() => {
    if (!cache) return;
    if (cache.query !== query) cache.depth = undefined;
    cache.query = query;
    cache.results = results;
    if (results) cache.depth = { live: results.live.pages, archive: results.archive.pages };
  }, [cache, query, results]);

  useEffect(() => {
    if (!pending || !allowed) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      const read = async (): Promise<SearchResults> => {
        if (pending.kind === 'first' || !results) {
          const [live, archive] = await Promise.all([
            readDepth<LiveMatch>(before => livePage(query, signal, before), depth?.live ?? 1, signal),
            readDepth<ArchiveMatch>(before => archivePage(query, signal, before), depth?.archive ?? 1, signal),
          ]);
          return { live, archive };
        }
        if (pending.kind === 'live' && results.live.next) {
          const page = await livePage(query, signal, results.live.next);
          return { ...results, live: { ...page, rows: [...results.live.rows, ...page.rows], pages: results.live.pages + 1 } };
        }
        if (pending.kind === 'archive' && results.archive.next) {
          const page = await archivePage(query, signal, results.archive.next);
          return { ...results, archive: { ...page, rows: [...results.archive.rows, ...page.rows], pages: results.archive.pages + 1 } };
        }
        return results;
      };
      void read().then(next => {
        if (signal.aborted) return;
        setResults(next);
        setPending(null);
      }).catch(() => {
        if (signal.aborted) return;
        controller.abort();
        setFailed(true);
      });
    }, pending.kind === 'first' && new URLSearchParams(query).has('q') ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [allowed, depth, pending, query, results]);

  function retry() {
    if (!pending) return;
    setFailed(false);
    setPending({ kind: pending.kind });
  }
  function loadMore() {
    if (cutoff && !pending) setPending({ kind: cutoff.kind });
  }
  return { matches, pending: !!pending, failed, more: !!cutoff, retry, loadMore };
}

const MAX_DAY_PAGE = 366;
type DatePage = { days: { date: string }[] };
export type SearchDateSession = { dates?: { days: string[]; more: boolean } };

export function SearchDates({ selected, choose, cache, onSettled }: {
  selected: string; choose(date: string): void; cache: SearchDateSession; onSettled(): void;
}) {
  const [dates, setDates] = useState(() => cache.dates);
  const [read, setRead] = useState<{ before?: string } | null>(() => dates ? null : {});
  const [failed, setFailed] = useState(false);
  const days = dates?.days ?? [];
  useLayoutEffect(() => { cache.dates = dates; }, [cache, dates]);
  useLayoutEffect(() => { if (!read || failed) onSettled(); }, [read, failed, onSettled]);
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    const path = 'room/archive/days' + (read.before ? '?' + new URLSearchParams({ before_date: read.before }) : '');
    void request<DatePage>(path, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      setDates(current => ({ days: [...(current?.days ?? []), ...result.days.map(item => item.date)], more: result.days.length === MAX_DAY_PAGE }));
      setRead(null);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 404) setRead(null);
      else setFailed(true);
    });
    return () => controller.abort();
  }, [read]);

  if (!days.length && !failed) return null;
  return <section className="nf-lib-dates" aria-label="按日期浏览">
    <div className="nf-lib-dates-header">
      <h3>按日期浏览</h3>
      {selected && <button type="button" className="nf-lib-action" onClick={() => choose('')}>返回全部日期</button>}
    </div>
    <div className="nf-lib-date-strip">
      {days.map(date => {
        const [year, month, day] = date.split('-').map(Number);
        const label = `${month}月${day}日`;
        return <button type="button" className="nf-lib-action nf-lib-date-chip" key={date}
          aria-label={`${year}年${label}`} aria-pressed={selected === date} onClick={() => choose(date)}>
          {label}<small>{year}年</small>
        </button>;
      })}
      {dates?.more && !failed && <button type="button" className="nf-lib-action" disabled={!!read}
        onClick={() => setRead({ before: days.at(-1) })}>更早日期</button>}
      {failed && <button type="button" className="nf-lib-action" onClick={() => {
        setFailed(false);
        setRead({ before: read?.before });
      }}>重试加载日期</button>}
    </div>
  </section>;
}

export function ArchiveSearchResult({ result, room, open, locate }: {
  result: ArchiveMatch; room: Room; open(src: string): void; locate(id: string, button: HTMLButtonElement): void;
}) {
  const { item } = result;
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!item.image) return;
    const url = URL.createObjectURL(item.image);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [item.image]);
  const stamp = new Date(result.at).toISOString();
  const beijing = localHistoryStamp(stamp);
  const day = beijing.slice(0, 10);
  const resultButton = <button type="button" className="nf-lib-result-main" data-search-target={contextRowId({kind:'archive',id:item.id})}
    onClick={event => locate(item.id, event.currentTarget)}>
    {item.speakerId === 'system' ? <span className="nf-lib-system-avatar" aria-hidden="true" /> : <Avatar id={item.speakerId} size={36} />}
    <span><small>{item.speakerId === 'a' || item.speakerId === 'b'
      ? (item.speakerId === room.me.id ? '我' : room.peer.name) + '　' : ''}<time dateTime={item.showTime ? stamp : day}>{item.showTime ? beijing : day}</time></small>
      <b>{item.text ?? '[图片]'}</b></span>
    <Icon name="right" size={16} />
  </button>;
  return src ? <div className="nf-lib-result-with-preview">{resultButton}
    <button type="button" className="nf-lib-result-preview" aria-label="预览图片" onClick={() => open(src)}>
      <img src={src} alt="" loading="lazy" decoding="async" />
    </button>
  </div> : resultButton;
}
