import { useCallback, useEffect, useRef, useState } from 'react';
import type { ArchiveEntry, ArchivePage } from '../../../packages/contracts/archive.ts';
import { ApiError, request } from '../api.ts';
import { Avatar } from '../art.tsx';
import { time } from '../messages.tsx';
import './archive.css';

type ArchiveImage = { src: string; width: number; height: number };
export type ArchiveRow = Omit<ArchiveEntry, 'image'> & { image: ArchiveImage | null };

function imageFromPng(base64: string, urls: Set<string>): ArchiveImage | null {
  if (!base64.startsWith('iVBORw0KGgo')) return null;
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = header.getUint32(16), height = header.getUint32(20);
    if (!width || !height) return null;
    const src = URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
    urls.add(src);
    return { src, width, height };
  } catch {
    return null;
  }
}

export function archiveRow(entry: ArchiveEntry, urls: Set<string>): ArchiveRow {
  return { ...entry, image: entry.image ? imageFromPng(entry.image, urls) : null };
}

type ArchiveState = { entries: ArchiveRow[]; more: boolean; failed: boolean };
const emptyArchive: ArchiveState = { entries: [], more: false, failed: false };

export function useArchive(beforeChange: (initial: boolean) => void) {
  const [archive, setArchive] = useState(emptyArchive);
  const [loading, setLoading] = useState(false);
  // Invalidate stale search results even if the subsequent image download fails.
  const [observed, setObserved] = useState<string>();
  type Session = {
    controller: AbortController; urls: Set<string>; pending: boolean; queued: boolean;
    revision?: string; generation: number; pages: number; retry: 'refresh' | 'older' | null;
  };
  const lifetime = useRef<Session>(null);

  const read = useCallback(async function fetchHistory(cursor?: ArchiveRow, refresh = false) {
    const active = lifetime.current;
    if (!active) return;
    if (active.pending) { if (refresh) active.queued = true; return; }
    const {signal} = active.controller;
    const generation = active.generation;
    const stale = () => signal.aborted || generation !== active.generation;
    active.pending = true;
    const fresh = new Set<string>();
    try {
      // A compact revision covers imports and hides on any date. Never refetch images on an unchanged resume.
      let revision = active.revision;
      if (!cursor) {
        try {
          const result = await request<{revision: string}>('room/archive/revision', {signal});
          if (stale()) return;
          revision = result.revision;
          setObserved(revision);
          // The second counter counts hidden batches. Never leave the previous
          // thumbnails visible while downloading their replacements.
          if (active.pages && revision && revision.split(':')[1] !== active.revision?.split(':')[1]) {
            beforeChange(false);
            for (const url of active.urls) URL.revokeObjectURL(url);
            active.urls.clear();
            setArchive(emptyArchive);
          }
          if (refresh && revision && revision === active.revision && !active.retry) return;
        } catch {
          if (stale()) return;
          revision = undefined;
          setObserved(previous => previous ?? 'unknown');
        }
      }
      setLoading(true);
      let edge = cursor ? {at: cursor.at, ordinal: cursor.ordinal, id: cursor.id} : undefined;
      const entries: ArchiveRow[] = [];
      let more = false, pages = 0;
      // Keep the user's loaded depth when a batch is added or hidden.
      do {
        const query = edge ? '?' + new URLSearchParams({
          before_at: String(edge.at), before_ordinal: String(edge.ordinal), before_id: edge.id,
        }) : '';
        const page = await request<ArchivePage>('room/archive' + query, {signal});
        if (stale()) return;
        for (const entry of page.entries) entries.push(archiveRow(entry, fresh));
        edge = page.entries.at(-1);
        more = page.more && !!edge;
        pages++;
      } while (!cursor && more && pages < active.pages);
      beforeChange(!cursor);
      if (!cursor) {
        for (const url of active.urls) URL.revokeObjectURL(url);
        active.urls.clear();
        active.revision = revision;
      }
      active.pages = cursor ? active.pages + pages : pages;
      for (const url of fresh) active.urls.add(url);
      fresh.clear();
      active.retry = null;
      setArchive(previous => ({
        entries: cursor ? [...previous.entries, ...entries] : entries, more, failed: false,
      }));
    } catch (error) {
      if (!stale() && (cursor || !(error instanceof ApiError && error.status === 404))) {
        active.retry = cursor ? 'older' : 'refresh';
        setArchive(previous => ({ ...previous, failed: true }));
      }
    } finally {
      for (const url of fresh) URL.revokeObjectURL(url);
      active.pending = false;
      if (!signal.aborted) {
        setLoading(false);
        if (active.queued) { active.queued = false; void fetchHistory(undefined, true); }
      }
    }
  }, [beforeChange]);

  useEffect(() => {
    const active: Session = {controller: new AbortController(), urls: new Set(), pending: false, queued: false, generation: 0, pages: 0, retry: null};
    lifetime.current = active;
    void read();
    const resume = () => { if (document.visibilityState === 'visible') void read(undefined, true); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', restore);
    return () => {
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', restore);
      lifetime.current = null;
      active.controller.abort();
      for (const src of active.urls) URL.revokeObjectURL(src);
    };
  }, [read]);

  const missing = useCallback((id: string) => {
    // A failed context lookup can be the first evidence of a hidden batch.
    const active = lifetime.current;
    if (!active) return;
    // An in-flight page may already contain the missing row. Discard that
    // response, then refresh from the server, including on older deployments.
    active.generation++;
    active.retry = 'refresh';
    setArchive(previous => ({ ...previous, entries: previous.entries.filter(row => row.id !== id) }));
    void read(undefined, true);
  }, [read]);
  const oldest = archive.entries.at(-1);
  return { ...archive, oldest, loading, missing, revision: observed,
    loadOlder: () => void read(lifetime.current?.retry === 'refresh' ? undefined : oldest) };
}

export function ArchiveMessage({ entry, mine, peerName, openImage }: {
  entry: ArchiveRow;
  mine: boolean;
  peerName: string;
  openImage(src: string): void;
}) {
  const { image, text } = entry;
  const stamp = new Date(entry.at).toISOString();
  const timestamp = entry.showTime && <span className="meta"><time dateTime={stamp}>{time(stamp)}</time></span>;
  const picture = image && <div className="bubble image">
    <button className="image-bubble" aria-label="查看大图" onClick={() => openImage(image.src)}>
      <img src={image.src} alt="图片消息" width={image.width} height={image.height} loading="lazy" decoding="async" />
    </button>
  </div>;
  const id = 'archive-' + entry.id;
  if (entry.speakerId === 'system') return <li id={id} className="archive-entry archive-system" aria-live="off">
    <div className="unit">
      {text && <p>{text}</p>}
      {picture}
      {timestamp}
    </div>
  </li>;
  return <li id={id} className={'line archive-entry ' + (mine ? 'mine' : 'theirs')} aria-live="off">
    <Avatar id={entry.speakerId} size={36} />
    <div className="unit">
      <span className="sr-only">{mine ? '我' : peerName}：</span>
      {text && <div className="bubble text"><p>{text}</p></div>}
      {picture}
      {timestamp}
    </div>
  </li>;
}
