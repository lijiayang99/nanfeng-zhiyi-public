import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from 'react';
import type { Message, Room } from '../../../packages/contracts/chat.ts';
import type { ContextTarget } from '../../../packages/contracts/context.ts';
import { Avatar, Icon } from '../art.tsx';
import { PendingMessages, type Outgoing } from './PendingMessages.tsx';
import { day, MessageItem } from '../messages.tsx';
import { ArchiveMessage, useArchive } from './Archive.tsx';
import { redactContext, useMessageContext, type TimelineEntry } from './useMessageContext.ts';

export type OpenImage = { src: string; seq?: number; archived?: boolean };
export type TimelineView = { messages: Message[]; older: boolean };

type TimelineProps = {
  room: Room;
  listRef: RefObject<HTMLElement | null>;
  view?: TimelineView;
  context?: ContextTarget;
  recalled: ReadonlySet<number>;
  outgoing: Outgoing[];
  loading: boolean;
  away: boolean;
  unread: number;
  toast: ReactNode;
  source: ReactNode;
  background?: ReactNode;
  onScroll(): void;
  onExit(): void;
  invalidateSearch(): void;
  confirmRecall(seq: number): void;
  latest(): void;
  loadOlder(): void;
  browseDays(): void;
  focusComposer(): void;
  showImage(image: OpenImage | null): void;
  loadClip: boolean;
  playClip: boolean;
  openClip(message: Message): void;
  showActions(message: Message): void;
  greet():void;
  locate(seq: number): void;
  retry(item: Outgoing): void;
  cancel(item: Outgoing): void;
};

function compareEntries(a: TimelineEntry, b: TimelineEntry) {
  if (a.at !== b.at) return a.at - b.at;
  if ('live' in a) return 'live' in b ? a.live.seq - b.live.seq : 1;
  if ('live' in b) return -1;
  const byOrdinal = a.archive.ordinal - b.archive.ordinal;
  if (byOrdinal || a.archive.id === b.archive.id) return byOrdinal;
  return a.archive.id < b.archive.id ? -1 : 1;
}

const noMessages: Message[] = [];

export function Timeline({ room: { me, peer }, listRef, view, context, recalled, outgoing, loading, away, unread, toast, source, background,
  onScroll, onExit, invalidateSearch, confirmRecall, latest, loadOlder, browseDays, focusComposer, showImage, loadClip, playClip, openClip, showActions, greet, locate, retry, cancel }: TimelineProps) {
  const activeContext = useRef(context);
  activeContext.current = context;
  const archiveAnchor = useRef<{ node?: Element; top: number; follow: boolean }>(null);
  const saveArchiveAnchor = useCallback((initial: boolean) => {
    if (activeContext.current) return;
    const list = listRef.current;
    if (!list) return;
    const top = list.getBoundingClientRect().top;
    const node = [...list.querySelectorAll('li[id],li.archive-entry')].find(row => row.getBoundingClientRect().bottom > top);
    const bottom = list.scrollHeight - list.clientHeight - list.scrollTop;
    archiveAnchor.current = { node, top: node?.getBoundingClientRect().top ?? 0, follow: initial && bottom < 48 };
  }, [listRef]);
  const archive = useArchive(saveArchiveAnchor);
  const closeImage = useCallback(() => showImage(null), [showImage]);
  const reading = useMessageContext(context, listRef, onExit, archive.revision, closeImage, invalidateSearch, archive.missing, confirmRecall);
  useLayoutEffect(() => {
    const anchor = archiveAnchor.current;
    const list = listRef.current;
    archiveAnchor.current = null;
    if (!anchor || !list || context) return;
    if (anchor.follow || !anchor.node) list.scrollTop = list.scrollHeight;
    else if (anchor.node.isConnected) list.scrollTop += anchor.node.getBoundingClientRect().top - anchor.top;
  }, [archive.entries, context, listRef]);

  const messages = view?.messages ?? noMessages;
  const { entries, liveEdge } = useMemo(() => {
    const liveEntries = messages.map(live => ({ at: Date.parse(live.createdAt), live }));
    const liveEdge = liveEntries.reduce((edge, row) => Math.min(edge, row.at), Infinity);
    // A native page still to come can contain messages between these rows.
    // Keep those archive rows behind the same button until the gap is filled.
    const visible = view ? archive.entries.filter(row => !view.older || row.at >= liveEdge) : [];
    const entries: TimelineEntry[] = [...liveEntries, ...visible.map(archive => ({ at: archive.at, archive }))];
    return { entries: entries.sort(compareEntries), liveEdge };
  }, [messages, view, archive.entries]);

  const hasOlder = !!view?.older || archive.more || archive.failed;
  const loadArchive = archive.failed || !view?.older || (archive.oldest !== undefined && archive.more && archive.oldest.at > liveEdge);
  const loadingOlder = loading || (loadArchive && archive.loading);
  const olderLabel = loadingOlder ? '正在加载…' : loadArchive && archive.failed ? '重试加载更早消息' : '更早消息';
  const shown = context ? reading.rows : entries;
  const contextRecalled = context?.kind === 'message' && recalled.has(context.seq);

  function pageButton(direction: 'before' | 'after', label: string) {
    if (reading.failedDirection === direction) return <button type="button" className="older" onClick={reading.retry}
      aria-label="重试定位"><span role="alert">加载失败，重试定位</span></button>;
    return <button type="button" className="older" disabled={!!reading.pending || !!reading.failure}
      onClick={() => reading.load(direction)}>{reading.pending?.direction === direction ? '正在加载…' : label}</button>;
  }

  const jump = (away || context) && <button className="jump" aria-label="回到最新消息" onClick={latest}>
    {unread ? unread + ' 条新消息' : source && '回到最新'}<Icon name="down" size={19} /></button>;
  return <>
    {source && <div className="reading-tools">{source}{jump}</div>}
    <div className={'wall'+(background?' custom-wallpaper':'')}>
    {background}
    <section className={'timeline' + (context ? ' timeline-context' : '')} ref={listRef} aria-label="聊天记录" onScroll={onScroll}>
      {context && reading.older && <div className="history-navigation">{pageButton('before', '更早消息')}</div>}
      {!context && (hasOlder || archive.entries.length > 0) && <div className="history-navigation">
      {hasOlder && <button className="older" disabled={loadingOlder} onClick={loadArchive ? archive.loadOlder : loadOlder}>{olderLabel}</button>}
      {(archive.entries.length>0 || archive.failed) && <button className="older" onClick={browseDays}><Icon name="search" size={15}/>按日期查找</button>}
      </div>}
      {context && reading.failedDirection === 'around' && <div className="context-feedback" role="alert">
        <p>{reading.failure}</p><button type="button" className="older" onClick={reading.retry}>重试定位</button>
      </div>}
      {context && !reading.failure && !shown.length && <p className="hint context-feedback" role="status">正在寻找当时的对话…</p>}
      {context && contextRecalled && !reading.failure && <p className="hint context-feedback" role="status">这条消息已撤回。</p>}
      {!context && view && !entries.length && !outgoing.length && !archive.loading && !archive.failed && <div className="empty-chat">
        <div className="pair"><Avatar id={me.id} size={60} /><Icon name="heart" solid size={22} /><Avatar id={peer.id} size={60} /></div>
        <h2>我们的小窗</h2><p>写下今天的第一句话吧。</p>
        <button onClick={focusComposer}>写消息 <Icon name="send" size={16} /></button>
      </div>}
      <ol aria-live={context ? 'off' : 'polite'} aria-relevant="additions">
        {shown.map((entry, i) => {
          const previous = shown[i - 1];
          const date = day(new Date(entry.at).toISOString());
          return <Fragment key={'archive' in entry ? 'archive:' + entry.archive.id : entry.live.seq}>
            {(!previous || day(new Date(previous.at).toISOString()) !== date) &&
              <li className="date" aria-live={'archive' in entry ? 'off' : undefined}><span>{date}</span></li>}
            {'archive' in entry
              ? <ArchiveMessage entry={entry.archive} mine={entry.archive.speakerId === me.id} peerName={peer.name} openImage={src => showImage({ src, archived:true })} />
              : <MessageItem message={context ? redactContext(entry.live, recalled) : entry.live} readOnly={!!context}
                mine={entry.live.speakerId === me.id} peerName={peer.name} onOpenImage={src => showImage({ src, seq: entry.live.seq })}
                loadClip={loadClip} playClip={playClip} onExit={onExit} onOpenClip={openClip}
                onGreet={greet} onAction={showActions} onLocate={locate} />}
          </Fragment>;
        })}
        {!context && <PendingMessages me={me.id} items={outgoing} retry={retry} cancel={cancel} />}
      </ol>
      {context && reading.newer && <div className="history-navigation context-newer">{pageButton('after', '更晚消息')}</div>}
    </section>
    {!source && jump}
    {toast}
    </div>
  </>;
}
