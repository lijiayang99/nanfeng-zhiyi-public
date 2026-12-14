import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { PERSPECTIVE_TEXT_LIMIT, type PerspectiveAction, type Perspectives } from '../../../packages/contracts/perspectives.ts';
import type { Room } from '../../../packages/contracts/chat.ts';
import { ApiError, request } from '../api.ts';
import './perspectives.css';

export function PerspectivePanel({ id, revision, peerName, memberId, removed, guard, keep, onExit }: {
  id: string; revision: number; peerName: string; memberId: string; removed: boolean;
  guard: RefObject<(() => boolean) | null>; keep: RefObject<boolean>; onExit(): void;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<Perspectives>();
  const [verified, setVerified] = useState<{ revision: number; refresh: number; removed: boolean }>();
  const [draft, setDraft] = useState('');
  const [clearConfirm, setClearConfirm] = useState(false);
  const [checking, setChecking] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [pending, setPending] = useState(false);
  const saving = useRef<AbortController>(null);
  const reading = useRef<AbortController>(null);
  const path = `room/moments/${id}/perspectives`;
  const dirty = !!draft.trim();
  const excess = Math.max(0, draft.trim().length - PERSPECTIVE_TEXT_LIMIT);
  const identityVerified = !!verified && verified.removed === removed;
  const current = identityVerified && verified.revision === revision && verified.refresh === refresh && !checking && !unavailable;

  useLayoutEffect(() => {
    keep.current = dirty || pending;
    guard.current = () => !!saving.current || (dirty && !confirm('放弃还没有封存的视角？'));
    return () => { guard.current = null; keep.current = false; };
  }, [dirty, guard, keep, pending]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  useEffect(() => () => { saving.current?.abort(); }, []);
  useEffect(() => {
    function reset() {
      reading.current?.abort();
      setVerified(undefined);
      setRefresh(n => n + 1);
    }
    function restorePage(event: PageTransitionEvent) { if (event.persisted) reset(); }
    document.addEventListener('visibilitychange', reset);
    window.addEventListener('pageshow', restorePage);
    return () => {
      document.removeEventListener('visibilitychange', reset);
      window.removeEventListener('pageshow', restorePage);
    };
  }, []);

  useEffect(() => {
    if (!open || pending || document.hidden) return;
    const controller = new AbortController();
    const { signal } = controller;
    reading.current = controller;
    setChecking(true);
    const read = async () => {
      if (removed) {
        const room = await request<Room>('room', { signal });
        if (room.me.id !== memberId) throw new ApiError(401);
      } else {
        const next = await request<Perspectives>(path, { signal });
        if (signal.aborted) return;
        setValue(next);
        setDraft(previous => next.mine.text === previous.trim() ? '' : previous);
      }
      if (!signal.aborted) { setVerified({ revision, refresh, removed }); setUnavailable(false); }
    };
    void read().catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { setVerified(undefined); onExit(); }
      else setUnavailable(true);
    }).finally(() => { if (!signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [memberId, open, onExit, path, pending, refresh, removed, revision]);

  async function submit(action: PerspectiveAction['action']) {
    if (!value || !current || removed || saving.current || (action === 'seal' && (!dirty || excess))) return;
    const controller = new AbortController();
    const { signal } = controller;
    saving.current = controller;
    setPending(true);
    setNotice('');
    if (action === 'withdraw') setDraft(previous => previous || value.mine.text || '');
    const input = action === 'seal' ? { action, revision: value.revision, text: draft.trim() } : { action, revision: value.revision };
    try {
      const next = await request<Perspectives>(path, { method: 'PUT', body: JSON.stringify(input), signal });
      if (signal.aborted) return;
      setValue(next);
      if (action === 'seal') setDraft('');
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { setVerified(undefined); onExit(); }
      else setNotice(error instanceof ApiError && error.status === 409 ? '视角状态已变化，请核对后再操作。' : '暂未收到确认，已保留本页文字。');
    } finally {
      saving.current = null;
      if (!signal.aborted) { setClearConfirm(false); setPending(false); }
    }
  }

  const canWrite = value?.mine.status === 'empty' && !value.revealed;
  const inactive = !current || pending;
  return <details className="perspective-panel" data-keep-open={dirty || pending} onToggle={event => {
    reading.current?.abort();
    setVerified(undefined);
    if (event.currentTarget.open) setRefresh(n => n + 1);
    setOpen(event.currentTarget.open);
  }}>
    <summary>两个人的视角</summary>
    {open && <div className="perspective-content">
      <p className="perspective-hint">各自写下那天的感受，两个人都封存后一起看。</p>
      <p className="perspective-hint">知道两人的缩写和共用密码，就能登录任一身份。</p>
      {unavailable && <div role="status">
        <p>暂时无法核实视角，请重新读取。</p>
        <button type="button" className="option" disabled={checking} onClick={() => setRefresh(n => n + 1)}>重新读取</button>
      </div>}
      {!current && !unavailable && <p className="perspective-hint" role="status">正在读取视角…</p>}
      {notice && <p role="status">{notice}</p>}
      {current && removed && dirty && <label>本页未封存的草稿，可复制后返回<textarea readOnly rows={4} value={draft} /></label>}
      {current && !removed && value &&
        <p className="perspective-status" role="status">{value.revealed ? '你们已一起揭晓' : value.theirs.status === 'sealed' ? peerName + '已封存' : peerName + '还未封存'}</p>
      }
      {identityVerified && !removed && canWrite && <form onSubmit={event => { event.preventDefault(); void submit('seal'); }}>
        <label>我的视角<textarea value={draft} rows={4} disabled={pending} aria-invalid={excess ? true : undefined}
          onChange={event => setDraft(event.target.value)} /></label>
        {excess > 0 && <p role="status">超出 {excess} 个字符，请缩短后封存。</p>}
        <button type="submit" className="primary" disabled={inactive || !dirty || excess > 0}>封存我的视角</button>
      </form>}
      {current && !removed && value && <>
        {value.mine.status === 'sealed' && <div className="perspective-note">
          <h3>{value.revealed ? '我的视角' : '我已封存'}</h3>
          <p>{value.mine.text}</p>
          {!value.revealed ? <button type="button" className="option" disabled={inactive} onClick={() => void submit('withdraw')}>收回我的视角</button> :
            clearConfirm ? <div className="perspective-actions">
              <button type="button" className="option" disabled={pending} onClick={() => setClearConfirm(false)}>取消</button>
              <button type="button" className="option" disabled={inactive} onClick={() => void submit('clear')}>确认清除我的视角</button>
            </div> : <button type="button" className="option" disabled={inactive} onClick={() => setClearConfirm(true)}>清除我的视角</button>}
        </div>}
        {value.mine.status === 'cleared' && <p className="perspective-hint">我的视角已清除</p>}
        {value.revealed && (value.theirs.status === 'sealed' ? <div className="perspective-note">
          <h3>{peerName}的视角</h3><p>{value.theirs.text}</p>
        </div> : <p className="perspective-hint">{peerName}已清除自己的视角</p>)}
        {!canWrite && dirty && <div>
          <label>本页未封存的草稿<textarea readOnly rows={3} value={draft} /></label>
          <button type="button" className="option" onClick={() => setDraft('')}>放弃这段草稿</button>
        </div>}
      </>}
    </div>}
  </details>;
}
