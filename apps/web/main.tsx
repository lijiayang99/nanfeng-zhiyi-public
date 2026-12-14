import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Room } from '../../packages/contracts/chat.ts';
import { ApiError, bindMember, expectedMember, retireMember, request } from './api.ts';
import { ApplicationShell } from './ApplicationShell.tsx';
import { sessionTextOutbox, sweepTextCancellations, type SessionTextOutbox } from './application/textOutboxSession.ts';
import { sweepTextOutbox } from './application/textOutbox.ts';
import './style.css';
import { Icon, Logo } from './art.tsx';

const shared = import.meta.env.VITE_SHARED_LOGIN === '1';
const authError = (error: unknown) => error instanceof ApiError && error.status === 401;

// One non-secret member hint for a new document after explicit re-login.
// No credentials or room data in URLs, application history or persistent storage.
const nextMember = 'nf-next-member';
function handoff(id?: string) {
  if (id === 'a' || id === 'b') {
    try { sessionStorage.setItem(nextMember,id); }
    catch { history.replaceState({[nextMember]:id},''); }
  }
  location.reload();
}
function takeMember() {
  let id: unknown;
  if (history.state?.[nextMember]) {
    id = history.state[nextMember];
    history.replaceState(null,'');
  } else {
    try {
      id = sessionStorage.getItem(nextMember);
      if (id) sessionStorage.removeItem(nextMember);
    } catch { /* unavailable in some webviews */ }
  }
  return id === 'a' || id === 'b' ? id : undefined;
}

function Login({ onLogin }: { onLogin(room: Room): void }) {
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const login = await request<{memberId?:string}>('session', { method: 'POST', body: JSON.stringify({
        login: data.get('login'), password: data.get('password'), remember: data.has('remember'),
      }) });
      // A second login starts a fresh document. Delayed work from the previous
      // room can never pick up the next member's request headers.
      if (expectedMember()) { handoff(login.memberId); return; }
      const current = await request<Room>('room',undefined,login.memberId);
      if (login.memberId && current.me.id !== login.memberId) throw new ApiError(401);
      onLogin(current);
    } catch (failure) {
      setError(authError(failure) ? (shared ? '昵称缩写或密码不正确。' : '账号或密码不正确。') :
        failure instanceof ApiError && failure.status === 429 ? '尝试次数过多，请稍后再试。' : '暂时无法登录，请重试。');
      setBusy(false);
    }
  }
  return <main className="welcome">
    <div className="cover" role="img" aria-label="两只猫依偎着看湖边的晚霞" />
    <section className="entry">
      <div className="signature"><Logo /><h1>南风知意</h1></div>
      <p className="motto">南风知我意，吹梦到西洲。</p>
      <form onSubmit={submit}>
        <label><Icon name="user" size={20} /><input name="login" aria-label={shared ? '昵称缩写':'账号'}
          placeholder={shared ? '昵称缩写':'账号'} autoComplete="username" autoCapitalize="none"
          spellCheck={false} required pattern={shared ? '[a-zA-Z]{1,12}' : undefined}
          className={shared ? 'initials' : ''} maxLength={shared ? 12 : 64} /></label>
        <label><Icon name="lock" size={20} /><input name="password" aria-label="密码"
          placeholder="密码" type={reveal ? 'text' : 'password'}
          autoComplete="current-password" required maxLength={shared ? 128 : 256} />
          <button type="button" className="round" aria-label={reveal ? '隐藏密码' : '显示密码'} onClick={() => setReveal(!reveal)}><Icon name={reveal ? 'hide' : 'eye'} size={20} /></button>
        </label>
        <label className="remember"><input type="checkbox" name="remember" defaultChecked />
          记住这台设备，下次直接进入
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="primary login-submit" disabled={busy}>{busy ? '正在登录…' : shared ? '进入小窗' : '登录'}</button>
      </form>
      <div className="private"><Icon name="heart" size={14} solid /> 只属于我们两个人</div>
    </section>
  </main>;
}

function App() {
  const [expected] = useState(takeMember);
  const [room, setRoom] = useState<Room | null | undefined>(undefined);
  const [error, setError] = useState(false);
  const textOutbox = useRef<SessionTextOutbox>(undefined);
  const exit = useRef(() => {
    textOutbox.current?.retire();
    textOutbox.current = undefined;
    retireMember();
    setRoom(null);
  }).current;
  function enter(current: Room) {
    bindMember(current.me.id);
    textOutbox.current?.close();
    textOutbox.current = sessionTextOutbox(current, exit);
    void textOutbox.current?.authorize();
    setRoom(current);
  }
  function check() {
    setError(false);
    void request<Room>('session/resume', { method: 'POST' }, expected).then(current => {
      if (expected && current.me.id !== expected) throw new ApiError(401);
      enter(current);
    }).catch(failure => {
      if (authError(failure)) setRoom(null);
      else setError(true);
    });
  }
  useEffect(() => { void sweepTextOutbox(); sweepTextCancellations(); check(); }, []);
  useEffect(() => {
    if (!room) return;
    const { me: { id: memberId }, textScope, videoScope, transcriptionScope } = room;
    const controller = new AbortController();
    let working = false;
    let last = Date.now();
    async function refresh() {
      if (document.hidden || working) return;
      const renew = Date.now() - last >= 12 * 60 * 60 * 1000;
      working = true;
      try {
        const current = renew
          ? await request<Room>('session/resume', { method: 'POST', signal: controller.signal })
          : await request<Room>('room', { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (current.me.id !== memberId || (textScope && current.textScope && current.textScope !== textScope) ||
            (videoScope && current.videoScope && current.videoScope !== videoScope) ||
            (transcriptionScope && current.transcriptionScope && current.transcriptionScope !== transcriptionScope)) {
          exit();
          return;
        }
        if (!textScope && current.textScope) enter({...current,videoScope,transcriptionScope});
        if (textOutbox.current?.setScopeAvailable(!!current.textScope)) window.dispatchEvent(new Event('online'));
        void sweepTextOutbox();
        sweepTextCancellations();
        if (renew) last = Date.now();
      } catch (failure) {
        if (authError(failure) && !controller.signal.aborted) exit();
      } finally { working = false; }
    }
    // Mobile pages can sleep for weeks. Check on return, not during background heartbeats.
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('pageshow', refresh);
    const timer = setInterval(refresh, 60 * 60 * 1000);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('pageshow', refresh);
      clearInterval(timer);
    };
  }, [room, exit]);
  if (room === undefined) return <main className="splash">
    <Logo />{error ? <><p role="alert">无法连接聊天室。</p><button onClick={check}>重试</button></> : <p role="status">正在打开小窗…</p>}
  </main>;
  return room ? <ApplicationShell key={room.me.id} room={room} textOutbox={textOutbox.current} onExit={exit} /> : <Login onLogin={enter} />;
}

createRoot(document.getElementById('root')!).render(<App />);
