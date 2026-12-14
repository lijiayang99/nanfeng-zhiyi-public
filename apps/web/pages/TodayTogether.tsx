import { useEffect, useRef, useState } from 'react';
import {
  todayStatuses, validTodayView, type TodayChange, type TodayStatus, type TodayView,
} from '../../../packages/contracts/today.ts';
import { ApiError, request } from '../api.ts';
import { Icon } from '../art.tsx';
import './today-together.css';

const labels: Record<TodayStatus, string> = {
  talk: '想聊一会儿', hug: '想被抱抱', quiet: '想安静一会儿', well: '今天挺好的',
};
type Loaded = { view: TodayView; deadline: number; revision: number };
type Draft = Pick<TodayChange, 'day' | 'statusRevision'> & { status: TodayStatus | null };

function confirms(view: TodayView, change: TodayChange) {
  if (view.day !== change.day) return false;
  if (change.action === 'status') return view.mine.status === change.status &&
    (view.mine.statusRevision === change.statusRevision || view.mine.statusRevision === change.statusRevision + 1);
  return view.theirs.statusRevision === change.statusRevision && view.theirs.responded === change.responded &&
    (view.theirs.responseRevision === change.responseRevision || view.theirs.responseRevision === change.responseRevision + 1);
}

export function TodayTogether({ peerName, revision, onExit }: { peerName:string; revision:number; onExit():void }) {
  const [loaded, setLoaded] = useState<Loaded>();
  const [mode, setMode] = useState<'initial'|'ready'|'unavailable'|'legacy'>('initial');
  const [refresh, setRefresh] = useState(0);
  const [checking, setChecking] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const reading = useRef<AbortController>(null);
  const writing = useRef<AbortController>(null);
  const uncertain = useRef<TodayChange>(null);
  const timers = useRef<{ expire?:number; wake?:number }>({});

  useEffect(() => {
    function onVisibility() {
      reading.current?.abort();
      setLoaded(undefined);
      setDraft(undefined);
      setNotice('');
      if (!document.hidden) setRefresh(value => value + 1);
    }
    function onRestore(event: PageTransitionEvent) { if (event.persisted) onVisibility(); }
    function onOnline() { if (!document.hidden) setRefresh(value => value + 1); }
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pageshow', onRestore);
    window.addEventListener('online', onOnline);
    return () => {
      writing.current?.abort();
      window.clearTimeout(timers.current.expire);
      window.clearTimeout(timers.current.wake);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pageshow', onRestore);
      window.removeEventListener('online', onOnline);
    };
  }, []);

  useEffect(() => {
    if (document.hidden) return;
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    const began = performance.now();
    setChecking(true);
    void request<TodayView>('room/today', { signal }).then(view => {
      if (signal.aborted) return;
      if (!validTodayView(view)) throw new Error('Invalid today response');
      const duration = view.expiresAt - view.serverNow;
      const deadline = began + duration;
      window.clearTimeout(timers.current.expire);
      window.clearTimeout(timers.current.wake);
      // Subtract the request time for hiding, but refresh after the actual Beijing boundary.
      const expire = window.setTimeout(() => { setLoaded(undefined); setDraft(undefined); setNotice(''); }, Math.max(0, deadline - performance.now()));
      const wake = window.setTimeout(() => { if (!document.hidden) setRefresh(value => value + 1); }, Math.max(250, duration + 25));
      timers.current = { expire, wake };
      setLoaded({ view, deadline, revision });
      setDraft(previous => previous?.day === view.day ? previous : undefined);
      setMode('ready');
      if (uncertain.current && confirms(view, uncertain.current)) {
        if (uncertain.current.action === 'status') setDraft(undefined);
        setNotice('已核对今天的状态。');
      }
      uncertain.current = null;
    }).catch(error => {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExit();
      else {
        setLoaded(undefined);
        setMode(error instanceof ApiError && error.status === 404 ? 'legacy' : 'unavailable');
      }
    }).finally(() => { if (!signal.aborted) setChecking(false); });
    return () => controller.abort();
  }, [revision, refresh, onExit]);

  const view = loaded && loaded.revision === revision && loaded.deadline > performance.now() && !document.hidden ? loaded.view : undefined;
  const disabled = !view || pending || checking || mode !== 'ready';
  const staleDraft = !!draft && (draft.day !== view?.day || draft.statusRevision !== view.mine.statusRevision);

  async function write(change: TodayChange) {
    if (disabled || writing.current || !loaded || performance.now() >= loaded.deadline) return;
    const controller = new AbortController();
    const { signal } = controller;
    writing.current = controller;
    uncertain.current = null;
    setPending(true);
    setNotice('');
    try {
      const result = await request<unknown>('room/today', { method:'PUT', body:JSON.stringify(change), signal });
      if (!validTodayView(result) || !confirms(result,change)) throw new Error('Unconfirmed today update');
      if (!signal.aborted && change.action === 'status') setDraft(undefined);
    } catch(error) {
      if (signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) onExit();
      else if (loaded.deadline > performance.now()) {
        if (error instanceof ApiError && error.status === 409) setNotice('当天状态已经变化，请核对后再操作。');
        else {
          uncertain.current = change;
          setNotice('这次操作还没收到确认，请查看核对结果。');
        }
      }
    } finally {
      if (writing.current === controller) writing.current = null;
      if (!signal.aborted) {
        reading.current?.abort();
        setLoaded(undefined);
        setChecking(true);
        setPending(false);
        setRefresh(value => value + 1);
      }
    }
  }

  if (mode === 'initial' || mode === 'legacy') return null;
  return <section className="today-together" aria-label="今天的我们" data-keep-open={pending || !!draft}>
    <header><h3><Icon name="heart" size={17}/>今天的我们</h3><time dateTime={view?.day}>{view?.day ? `${view.day.slice(5).replace('-', '月')}日` : '北京时间'}</time></header>
    {view && <div className="today-sides" aria-busy={pending || checking}>
      <div>
        <h4>我</h4>
        <p>{view.mine.status ? labels[view.mine.status] : '还没有分享状态'}</p>
        {view.mine.responded && <p className="today-reaction">{peerName}回应了「我在」</p>}
        {!draft && <div className="today-actions">
          <button type="button" className="option" disabled={disabled} onClick={() => {
            setNotice(''); setDraft({ day:view.day, status:view.mine.status, statusRevision:view.mine.statusRevision });
          }}>{view.mine.status ? '更改我的状态' : '选择我的状态'}</button>
          {view.mine.status && <button type="button" className="option" disabled={disabled}
            onClick={() => void write({ action:'status', day:view.day, status:null, statusRevision:view.mine.statusRevision })}>清除我的状态</button>}
        </div>}
      </div>
      <div>
        <h4>{peerName}</h4>
        <p>{view.theirs.status ? labels[view.theirs.status] : '还没有分享状态'}</p>
        {view.theirs.status && <button type="button" className="option" disabled={disabled} onClick={() => void write({
          action:'response', day:view.day, statusRevision:view.theirs.statusRevision,
          responded:!view.theirs.responded, responseRevision:view.theirs.responseRevision,
        })}>{view.theirs.responded ? '撤回「我在」' : '回应「我在」'}</button>}
      </div>
    </div>}
    {draft && view && <div className="today-draft" role="group" aria-label="选择当天状态">
      <div className="today-choices">{todayStatuses.map(status => <button type="button" key={status} className="option" aria-pressed={draft.status===status}
        disabled={pending || staleDraft} onClick={() => setDraft({ ...draft, status })}>{labels[status]}</button>)}</div>
      {staleDraft && <p role="status">你的状态已更新，请返回核对后重新选择。</p>}
      <div className="today-actions">
        <button type="button" className="option" disabled={pending} onClick={() => setDraft(undefined)}>取消</button>
        <button type="button" className="primary" disabled={disabled || staleDraft || !draft.status} onClick={() => void write({ action:'status', ...draft })}>确认分享</button>
      </div>
    </div>}
    {notice && <p role="status">{notice}</p>}
    {mode === 'unavailable' ? <div className="today-actions"><p role="status">暂时无法核对当天状态。</p>
      <button type="button" className="option" disabled={checking} onClick={() => setRefresh(value => value + 1)}>重新读取</button>
    </div> : !view && <p role="status">正在核对当天状态…</p>}
  </section>;
}
