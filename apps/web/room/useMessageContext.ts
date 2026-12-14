import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { withdrawn, type Message } from '../../../packages/contracts/chat.ts';
import { contextRowId, type ContextDirection, type ContextPage, type ContextTarget } from '../../../packages/contracts/context.ts';
import { ApiError, request } from '../api.ts';
import { archiveRow, type ArchiveRow } from './Archive.tsx';

export type TimelineEntry = { at: number; live: Message } | { at: number; archive: ArchiveRow };
type State = { generation: number; origin: ContextTarget; rows: TimelineEntry[]; older: boolean; newer: boolean };
type Attempt = { generation: number; origin: ContextTarget; target: ContextTarget; direction: ContextDirection };
type Scope = { controller: AbortController; urls: Set<string> };

function targetFor(row: TimelineEntry): ContextTarget {
  return 'archive' in row ? { kind: 'archive', id: row.archive.id } : { kind: 'message', seq: row.live.seq };
}

export function redactContext(message: Message, recalled: ReadonlySet<number>) {
  if (recalled.has(message.seq)) return withdrawn(message);
  if (message.replyTo && recalled.has(message.replyTo.seq)) return { ...message, replyTo: withdrawn(message.replyTo) };
  return message;
}

export function useMessageContext(target: ContextTarget | undefined, listRef: RefObject<HTMLElement | null>, onExit: () => void,
  archiveRevision: string | undefined, closeImage: () => void, invalidateSearch: () => void, missing: (id: string) => void,
  confirmRecall: (seq: number) => void) {
  const [state, setState] = useState<State>();
  const [attempt, setAttempt] = useState<Attempt>();
  const [failure, setFailure] = useState('');
  const [generation, setGeneration] = useState(0);
  const scope = useRef<Scope>(null);
  const anchor = useRef<{ element: Element; top: number }>(null);
  const focused = useRef(false);
  const seenRevision = useRef<string>(undefined);
  const key = target && contextRowId(target);
  const visible = state?.origin === target && state?.generation === generation ? state : undefined;

  useEffect(() => {
    if (archiveRevision === undefined) return;
    const previous = seenRevision.current;
    seenRevision.current = archiveRevision;
    // A slow first revision may arrive after search or a preview has opened.
    if (previous !== archiveRevision) {
      invalidateSearch();
      if (!target) return;
      closeImage();
      setGeneration(n => n + 1);
    }
  }, [archiveRevision, closeImage, invalidateSearch, target]);

  useEffect(() => {
    if (!target || !key) {
      setAttempt(undefined);
      setState(undefined);
      setFailure('');
      return;
    }
    const active = { controller: new AbortController(), urls: new Set<string>() };
    scope.current = active;
    anchor.current = null;
    focused.current = false;
    setFailure('');
    setState(undefined);
    setAttempt({ generation, origin: target, target, direction: 'around' });
    return () => {
      scope.current = null;
      active.controller.abort();
      for (const src of active.urls) URL.revokeObjectURL(src);
    };
  }, [generation, key, target]);

  useEffect(() => {
    const active = scope.current;
    if (!attempt || !active || !target || attempt.origin !== target || attempt.generation !== generation) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    active.controller.signal.addEventListener('abort', abort, { once: true });
    const params = new URLSearchParams({ direction: attempt.direction });
    if (attempt.target.kind === 'archive') params.set('archive_id', attempt.target.id);
    else params.set('seq', String(attempt.target.seq));
    void request<ContextPage>('room/context?' + params, { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const rows: TimelineEntry[] = result.rows.map(row => row.kind === 'message'
        ? { at: Date.parse(row.message.createdAt), live: row.message }
        : { at: row.entry.at, archive: archiveRow(row.entry, active.urls) });
      const list = listRef.current;
      if (list && attempt.direction !== 'around') {
        const bounds = list.getBoundingClientRect();
        const element = [...list.querySelectorAll('li[id]')].find(row => row.getBoundingClientRect().bottom > bounds.top);
        if (element) anchor.current = { element, top: element.getBoundingClientRect().top };
      }
      setState(previous => {
        if (!previous || attempt.direction === 'around') return { generation, origin: target, rows, older: result.older, newer: result.newer };
        return attempt.direction === 'before'
          ? { ...previous, rows: [...rows, ...previous.rows], older: result.older }
          : { ...previous, rows: [...previous.rows, ...rows], newer: result.newer };
      });
      setAttempt(undefined);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExit();
      else if (error instanceof ApiError && error.status === 410) {
        if (attempt.target.kind === 'message') confirmRecall(attempt.target.seq);
        else invalidateSearch();
        setFailure('这条消息已撤回。');
      }
      else if (error instanceof ApiError && error.status === 404) {
        invalidateSearch();
        if (attempt.target.kind === 'archive') missing(attempt.target.id);
        if (attempt.direction === 'around') setFailure('这条消息已隐藏或不可用。');
        else { closeImage(); setGeneration(n => n + 1); }
      }
      else setFailure('暂时无法读取聊天，请重试。');
    });
    return () => { controller.abort(); active.controller.signal.removeEventListener('abort', abort); };
  }, [attempt, closeImage, confirmRecall, generation, invalidateSearch, missing, target, listRef, onExit]);

  useLayoutEffect(() => {
    if (!visible || !key) return;
    const list = listRef.current;
    if (!list) return;
    const previous = anchor.current;
    anchor.current = null;
    if (previous?.element.isConnected) list.scrollTop += previous.element.getBoundingClientRect().top - previous.top;
    if (focused.current) return;
    const row = document.getElementById(key);
    if (!row) return;
    focused.current = true;
    const box = row.getBoundingClientRect(), bounds = list.getBoundingClientRect();
    list.scrollTop += box.top - bounds.top - Math.max(0, (bounds.height - box.height) / 2);
    row.classList.add('highlight');
    const timeout = window.setTimeout(() => row.classList.remove('highlight'), 1800);
    return () => { window.clearTimeout(timeout); row.classList.remove('highlight'); };
  }, [key, listRef, visible]);

  function load(direction: 'before' | 'after') {
    if (!visible || attempt || !target) return;
    const row = direction === 'before' ? visible.rows[0] : visible.rows.at(-1);
    if (row) setAttempt({ generation, origin: target, target: targetFor(row), direction });
  }
  function retry() {
    if (!attempt) return;
    setFailure('');
    setAttempt({ ...attempt });
  }
  const currentAttempt = attempt?.origin === target && attempt?.generation === generation ? attempt : undefined;
  return { rows: visible?.rows ?? [], older: visible?.older, newer: visible?.newer,
    failedDirection: failure ? currentAttempt?.direction : undefined,
    pending: currentAttempt && !failure ? currentAttempt : undefined, failure: currentAttempt ? failure : '', load, retry };
}
