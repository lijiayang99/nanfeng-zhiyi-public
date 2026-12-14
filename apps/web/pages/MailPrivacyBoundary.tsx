import { useCallback, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { Room } from '../../../packages/contracts/chat.ts';
import { ApiError, request } from '../api.ts';

type Phase = 'verified' | 'checking' | 'failed';

export function useMailPrivacy(member: string, expired: () => void, sameLogin?: (room:Room)=>boolean) {
  // The room mounts only after the initial login or resume confirms this member.
  const [phase, setPhase] = useState<Phase>(() => document.hidden ? 'checking' : 'verified');
  const latest = useRef(phase);
  latest.current = phase;
  const active = useRef<AbortController>(null);

  const mask = useCallback(() => {
    active.current?.abort();
    active.current = null;
    // Commit before the browser can retain the page or expose it on return.
    flushSync(() => setPhase('checking'));
  }, []);

  const retry = useCallback(() => {
    mask();
    if (document.hidden) return;
    const check = new AbortController();
    active.current = check;
    void request<Room>('room', { signal: check.signal }).then(room => {
      if (check.signal.aborted) return;
      if (room.me?.id !== member || sameLogin?.(room)===false) expired();
      else if (!document.hidden) setPhase('verified');
    }).catch(error => {
      if (check.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) expired();
      else setPhase('failed');
    }).finally(() => { if (active.current === check) active.current = null; });
  }, [expired, mask, member, sameLogin]);

  useLayoutEffect(() => {
    function visibility() { if (document.hidden) mask(); else retry(); }
    function restored(event: PageTransitionEvent) { if (event.persisted) retry(); }
    function connected() { if (latest.current !== 'verified' && !active.current && !document.hidden) retry(); }
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', mask);
    window.addEventListener('focus', retry);
    window.addEventListener('pagehide', mask);
    window.addEventListener('pageshow', restored);
    window.addEventListener('online', connected);
    return () => {
      active.current?.abort();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', mask);
      window.removeEventListener('focus', retry);
      window.removeEventListener('pagehide', mask);
      window.removeEventListener('pageshow', restored);
      window.removeEventListener('online', connected);
    };
  }, [mask, retry]);

  return { verified: phase === 'verified', failed: phase === 'failed', retry };
}

export type MailLeaveRequest = (home?: boolean) => boolean;
type BackIntercept = RefObject<(() => boolean) | null>;

export function MailPrivacyBoundary({ privacy, intercept, headerLeave, leave, children }: {
  privacy: ReturnType<typeof useMailPrivacy>; intercept: BackIntercept;
  headerLeave: RefObject<MailLeaveRequest | null>; leave(home: boolean): void;
  children(intercept: BackIntercept): ReactNode;
}) {
  const contentBack = useRef<(() => boolean) | null>(null);
  const [leaving, setLeaving] = useState<{ home: boolean }>();
  const masked = !privacy.verified || !!leaving;

  useLayoutEffect(() => {
    function requestLeave(home = false) {
      if (leaving) { setLeaving(undefined); return true; }
      if (privacy.verified) return contentBack.current?.() ?? false;
      if (!contentBack.current) return false;
      setLeaving({ home });
      return true;
    }
    intercept.current = requestLeave;
    headerLeave.current = requestLeave;
    return () => {
      if (intercept.current === requestLeave) intercept.current = null;
      if (headerLeave.current === requestLeave) headerLeave.current = null;
    };
  }, [headerLeave, intercept, leaving, privacy.verified]);

  return <>
    <div hidden={masked} inert={masked}>{children(contentBack)}</div>
    {masked && <section className="mail-paper" aria-label="信箱身份核对">
      {leaving ? <div role="group" aria-label="确认离开信箱">
        <p>离开后，本页未寄出的草稿无法找回。已提交的信件仍按原状态处理。</p>
        <button className="primary" type="button" autoFocus onClick={() => setLeaving(undefined)}>继续等待核对</button>
        <button className="option" type="button" onClick={() => leave(leaving.home)}>放弃草稿并离开</button>
      </div> : <>
        <p role="status">{privacy.failed ? '暂时不能核对身份。信箱和本页草稿已暂时隐藏。' : '正在核对信箱身份…'}</p>
        {privacy.failed && <button className="option" type="button" onClick={privacy.retry}>重新核对身份</button>}
      </>}
    </section>}
  </>;
}
