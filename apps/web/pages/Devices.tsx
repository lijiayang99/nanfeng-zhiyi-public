import { useEffect, useState } from 'react';
import type { Room } from '../../../packages/contracts/chat.ts';
import { ApiError, request } from '../api.ts';
import { Icon } from '../art.tsx';
import { SharedLogin } from '../pairing.tsx';
import { PushPanel } from '../push.tsx';

export function DevicesPage({ room, expired }: { room: Room; expired(): void }) {
  return <><Devices room={room} expired={expired} /><PushPanel /></>;
}

function Devices({ room, expired }: { room: Room; expired(): void }) {
  const [remembered, setRemembered] = useState<boolean | null>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  async function manage(action: 'check' | 'remember' | 'others') {
    setBusy(true);
    setConfirm(false);
    setError('');
    setResult('');
    try {
      if (action === 'others') {
        await request('session/others', { method: 'DELETE' });
        setResult('已退出此账号在其他浏览器的登录。');
      } else {
        const session = await request<{ remembered: boolean | null }>(
          action === 'check' ? 'session' : 'session/remember',
          { method: action === 'check' ? 'GET' : 'PUT' });
        setRemembered(session.remembered);
      }
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 401) expired();
      else setError('未能完成操作，请检查网络后重试。');
    } finally { setBusy(false); }
  }
  useEffect(() => { void manage('check'); }, []);
  return <div className="devices-info" data-keep-open={confirm || busy}>
    {remembered === undefined ? <button className="option" disabled={busy} onClick={() => void manage('check')}>
      {busy ? '正在读取…' : '重新读取登录状态'}
    </button> : <>
      <div className="lamp-card">
        <Icon name="lock" size={26} />
        <div><h3>{remembered ? '已记住这台设备' : remembered === false ? '临时登录' : '沿用之前的登录'}</h3>
          <p>{remembered ? '用这个浏览器打开同一地址，就能直接聊天。连续一年没打开时需要重新登录。'
            : remembered === false ? '本次登录最长 24 小时。用完共用设备，请主动退出。'
              : '之前的登录仍按原期限到期。如果是自己的设备，可以现在记住。'}</p>
        </div>
      </div>
      {import.meta.env.VITE_SHARED_LOGIN === '1' && (remembered ? <SharedLogin room={room} expired={expired} />
        : <p>请在已记住登录的个人设备上设置共同密码。</p>)}
      {remembered === null && <button className="primary" disabled={busy}
        onClick={() => void manage('remember')}>记住这台设备</button>}
      <p>修改密码后，已经登录的设备仍然有效。如需撤销，请分别在两个账号下管理其他设备。</p>
      <p>换了手机，或曾在别处登录过？可以让这个账号在其他浏览器退出。当前浏览器和对方的账号不受影响。</p>
      {confirm ? <div className="durations">
        <button className="option" onClick={() => setConfirm(false)}>取消</button>
        <button className="primary" onClick={() => void manage('others')}>确认退出其他设备</button>
      </div> : <button className="option" disabled={busy} onClick={() => { setResult(''); setConfirm(true); }}>退出其他设备</button>}
    </>}
    {error && <p role="alert">{error}</p>}
    {result && <p role="status">{result}</p>}
  </div>;
}
