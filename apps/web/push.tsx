import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, request } from './api.ts';
import './push.css';

type Status = { publicKey: string; enabled: boolean; revision?: string; fingerprint?: string; stale?:boolean };
function supportHint() {
  if (!window.isSecureContext) return '请通过 HTTPS 打开后再启用提醒。';
  const wechat = /MicroMessenger/i.test(navigator.userAgent);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !window.matchMedia('(display-mode: standalone)').matches) {
    return '在 Safari 点击分享，选择“添加到主屏幕”，再从主屏幕打开并开启提醒。';
  }
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    return wechat ? '微信里不能开启后台提醒。请点右上角菜单，选择在浏览器打开，再来这里开启。'
      : '此浏览器不支持后台提醒。请换用支持通知的系统浏览器。';
  }
  if (Notification.permission === 'denied') return '请先在浏览器或系统设置中允许本站发送通知。';
  return '';
}

function rawKey(key: string) {
  const data = atob(key.replaceAll('-', '+').replaceAll('_', '/').padEnd(Math.ceil(key.length / 4) * 4, '='));
  return Uint8Array.from(data, c => c.charCodeAt(0));
}

async function subscribe(status: Status) {
  await navigator.serviceWorker.register('/push-sw.js', { scope: '/' });
  const registration = await Promise.race([navigator.serviceWorker.ready,
    new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('timeout')),10000))]);
  const appKey = rawKey(status.publicKey);
  let current = await registration.pushManager.getSubscription();
  if (current) {
    const boundKey = new Uint8Array(current.options.applicationServerKey ?? new ArrayBuffer(0));
    if (boundKey.length !== appKey.length || boundKey.some((n, i) => n !== appKey[i])) {
      await current.unsubscribe();
      current = null;
    }
  }
  current ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey });
  await request('me/push', { method: 'PUT', body: JSON.stringify({ endpoint: current.endpoint, revision: status.revision ?? null }) });
}

async function fingerprint(endpoint: string) {
  const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(endpoint));
  return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
}

async function readStatus() {
  const state = await request<Status>('me/push');
  if (typeof state?.enabled !== 'boolean' || typeof state.publicKey !== 'string' || !state.publicKey ||
      (state.enabled && (typeof state.revision !== 'string' || !state.revision || typeof state.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(state.fingerprint)))) {
    throw new Error('invalid push status');
  }
  if (!state.enabled || supportHint()) return state;
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription();
  if (!sub || Notification.permission!=='granted') return {...state,stale:true};
  return {...state,stale:state.fingerprint !== await fingerprint(sub.endpoint)};
}

const changed = 'nf-push-change';

function announceChange(sender?: BroadcastChannel) {
  window.dispatchEvent(new Event(changed));
  // A late completion may outlive its settings panel. Send invalidation only.
  try {
    const channel = sender ?? new BroadcastChannel(changed);
    channel.postMessage(null);
    if (!sender) channel.close();
  } catch { /* Other tabs also recheck on foreground. */ }
}

async function changeSubscription(status: Status, enable: boolean) {
  const exclusive = typeof navigator.locks?.request === 'function';
  async function apply() {
    if (enable) {
      await subscribe(status);
      return;
    }
    await request('me/push', { method: 'DELETE', body: JSON.stringify({revision:status.revision}) });
    // Without a cross-tab lock another page may already be using this
    // subscription again. Removing the server binding stops new deliveries.
    if (exclusive && 'serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration('/');
      const sub = await reg?.pushManager.getSubscription();
      if (sub && await fingerprint(sub.endpoint) === status.fingerprint) await sub.unsubscribe();
    }
  }
  // Do not let an old tab unsubscribe the newly enabled browser subscription.
  if (exclusive) await navigator.locks.request('nf-push-settings', apply);
  else await apply();
}

export function PushPanel() {
  const [status, setStatus] = useState<Status>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const sender = useRef<BroadcastChannel | undefined>(undefined);
  const permissionVersion = useRef(0);
  const revision = useRef(0);
  const changing = useRef(false);
  const hint = supportHint();

  const refresh = useCallback(async (message = '') => {
    if (changing.current) return;
    const id = ++revision.current;
    try {
      const state = await readStatus();
      if (revision.current !== id) return;
      setStatus(state);
      setNote(message);
    } catch {
      if (revision.current !== id) return;
      setStatus(undefined);
      setNote('暂时无法核对提醒设置。重试只会查询当前状态。');
    } finally {
      if (revision.current === id) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const check = () => { if (!document.hidden) void refresh(); };
    const invalidate = () => { permissionVersion.current++; check(); };
    document.addEventListener('visibilitychange',check);
    window.addEventListener(changed,invalidate);
    try {
      sender.current = new BroadcastChannel(changed);
      sender.current.onmessage = invalidate;
    } catch { /* Foreground refresh still works. */ }
    void refresh();
    return () => {
      revision.current++;
      document.removeEventListener('visibilitychange',check);
      window.removeEventListener(changed,invalidate);
      sender.current?.close();
      sender.current = undefined;
    };
  }, [refresh]);

  async function act(action: 'toggle' | 'repair' | 'test') {
    if (changing.current) return;
    if (!status) { setNote(''); await refresh(); return; }
    const id = ++revision.current;
    changing.current = true;
    setBusy(true);
    setNote('');
    let message = '';
    let changedDevice = false;
    try {
      if (action === 'test') {
        const { result } = await request<{result:string}>('me/push/test',{method:'POST'});
        changedDevice = result === 'expired';
        if (result === 'expired') message = '测试时订阅已失效，已重新核对。';
        else if (result === 'accepted') message = '推送服务已接收。请查看本机通知中心，未收到时请检查系统通知和勿扰设置。';
        else message = '推送服务暂未接收，请稍后再试。';
      } else {
        const version = permissionVersion.current;
        const enable = action === 'repair' || !status.enabled;
        // Ask inside the user gesture. A late grant must not undo a newer setting.
        if (enable && Notification.permission !== 'granted') {
          if (await Notification.requestPermission() !== 'granted') {
            message = '未获得通知权限。';
            return;
          }
          if (revision.current !== id || permissionVersion.current !== version) return;
        }
        changedDevice = true;
        await changeSubscription(status, enable);
      }
    } catch (error) {
      if (action === 'test') message = error instanceof ApiError && error.status === 429
        ? '请间隔 15 秒再测试。' : '网络异常，暂时无法确认发送结果。';
      else if (error instanceof ApiError && error.status === 409) message = '提醒设置已变化，已按最新状态显示。';
      else message = '操作未收到完整确认，已重新核对当前设置。';
    } finally {
      if (changedDevice) announceChange(sender.current);
      changing.current = false;
      if (revision.current === id) await refresh(message);
    }
  }

  const retry = !status && !!note;
  const description = hint || (status?.stale ? '本机订阅已变化，请重新连接提醒。' : status?.enabled
    ? '已开启。通知不显示正文，退出本机登录后自动停止。'
    : '未开启。通知不显示聊天内容。');
  return <div className="push-panel" data-keep-open={busy}>
    <div>
      <strong>本机新消息提醒</strong>
      <button type="button" onClick={()=>void act('toggle')} disabled={busy || (!status && !retry) || (status?.enabled === false && !!hint)}
        aria-label={retry ? '重试读取本机新消息提醒' : status?.enabled ? '关闭本机新消息提醒' : '开启本机新消息提醒'}>
        {busy ? '处理中…' : !status ? (retry ? '重试' : '读取中…') : status.enabled ? '关闭' : '开启'}
      </button>
    </div>
    <p aria-live="polite">{note}{status && description}</p>
    {status?.enabled && !hint && <button className="push-probe" type="button" disabled={busy}
      onClick={()=>void act(status.stale ? 'repair' : 'test')}>
      {status.stale ? '重新连接提醒' : '发一条本机测试通知'}
    </button>}
  </div>;
}
