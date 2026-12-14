import { useEffect, type RefObject } from 'react';
import type { Message } from '../../packages/contracts/chat.ts';
import { request } from './api.ts';
import type { connect } from './live.ts';

// A tall bubble can fill the screen without ever being 50% visible.
function visible(node: HTMLElement, bounds: DOMRect) {
  const rect = node.getBoundingClientRect();
  const viewport = window.visualViewport;
  const top = Math.max(bounds.top, viewport?.offsetTop ?? 0);
  const bottom = Math.min(bounds.bottom, (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight));
  const start = Math.max(rect.top, top);
  const end = Math.min(rect.bottom, bottom);
  if (end <= start || end - start < Math.min(rect.height, bottom - top) / 2) return false;
  return node.contains(document.elementFromPoint(rect.left + rect.width / 2, (start + end) / 2));
}

export function useReadReceipts(timeline: RefObject<HTMLElement | null>,
  live: RefObject<ReturnType<typeof connect> | null>, active: boolean, messages?: Message[]) {
  useEffect(() => {
    const root = timeline.current;
    const handle = live.current;
    if (!active || !root || !handle || !messages) return;
    const unread = root.querySelectorAll<HTMLElement>('[data-unread-seq]');
    if (!unread.length) return;

    const candidates = new Set<HTMLElement>();
    const since = new Map<HTMLElement, number>();
    let timer: number | undefined;
    let disposed = false;
    let sending = false;
    function check() {
      clearTimeout(timer);
      if (disposed || !root || !handle) return;
      if (document.hidden || !document.hasFocus() || !candidates.size) {
        since.clear();
        return;
      }
      if (sending) return;
      const bounds = root.getBoundingClientRect();
      const now = performance.now();
      const seqs: number[] = [];
      for (const node of candidates) {
        if (!visible(node, bounds)) since.delete(node);
        else if (!since.has(node)) since.set(node, now);
        else if (now - since.get(node)! >= 400) seqs.push(Number(node.dataset.unreadSeq));
        if (seqs.length === 100) break;
      }
      if (!seqs.length) {
        timer = window.setTimeout(check, since.size ? 210 : 750);
        return;
      }
      sending = true;
      void request('room/reads', {method: 'PUT', body: JSON.stringify({seqs})})
        .then(() => handle.markRead(seqs))
        .catch(() => {
          sending = false;
          since.clear();
          if (!disposed) timer = window.setTimeout(check, 2000);
        });
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const node = entry.target as HTMLElement;
        if (entry.isIntersecting) candidates.add(node);
        else { candidates.delete(node); since.delete(node); }
      }
      check();
    }, {root, threshold: [0, 0.5]});
    unread.forEach(node => observer.observe(node));
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    return () => {
      disposed = true;
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
    };
  }, [timeline, live, active, messages]);
}
