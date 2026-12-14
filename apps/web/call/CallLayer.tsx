import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useOverlayBack } from '../navigation/overlayBack.ts';
import { Avatar } from '../art.tsx';
import { formatDuration } from '../format/formatDuration.ts';
import type { CallControls, CallState } from './useCall.ts';
import './call.css';

const glyphs = {
  call: <path d="m7 3 2.4 4.4-2.1 2.1a14.1 14.1 0 0 0 7.2 7.2l2.1-2.1L21 17v2a2 2 0 0 1-2.3 2A18 18 0 0 1 3 5.3 2 2 0 0 1 5 3z" />,
  hangup: <path d="M3 13.5v-2.8a2 2 0 0 1 1.1-1.8 17.2 17.2 0 0 1 15.8 0 2 2 0 0 1 1.1 1.8v2.8a1 1 0 0 1-1.3.9l-3.7-1v-2.9a13.8 13.8 0 0 0-8 0v2.9l-3.7 1a1 1 0 0 1-1.3-.9z" />,
  video: <><rect x="3" y="6" width="12" height="12" rx="2" /><path d="m15 10 5-3v10l-5-3" /></>,
  videoOff: <><path d="M4 4l16 16M9 6h4a2 2 0 0 1 2 2v1l5-2v9.5M3 8v8a2 2 0 0 0 2 2h8a2 2 0 0 0 1.6-.8" /></>,
  mic: <><rect x="9" y="3" width="6" height="12" rx="3" /><path d="M5 11v1a7 7 0 0 0 14 0v-1m-7 8v3m-3 0h6" /></>,
  micOff: <><path d="m3 3 18 18M9 9v3a3 3 0 0 0 4.8 2.4M15 10V6a3 3 0 0 0-5.3-2M5 11v1a7 7 0 0 0 11.3 5.5M19 11v1a7 7 0 0 1-.2 1.7M12 19v3m-3 0h6" /></>,
  switch: <><path d="M20 10a8 8 0 0 0-13.8-3L4 9m0-5v5h5m-5 5a8 8 0 0 0 13.8 3l2.2-2m0 5v-5h-5" /><circle cx="12" cy="12" r="2" /></>,
  minimize: <path d="M5 8h5V3m-5 0 5 5m9 8h-5v5m5 0-5-5" />,
  expand: <path d="M9 4H4v5m0-5 5 5m6 11h5v-5m0 5-5-5" />,
  sound: <><path d="M3 9v6h4l5 4V5L7 9H3zm12 0a4 4 0 0 1 0 6m3-9a8 8 0 0 1 0 12" /></>,
};

type Glyph = keyof typeof glyphs;

function CallIcon({ name, size = 24 }: { name: Glyph; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">{glyphs[name]}</svg>;
}

function CallButton({ name, children, tone, onClick, testId, disabled, pressed }: {
  name: Glyph;
  children: ReactNode;
  tone?: 'decline' | 'answer';
  onClick(): void;
  testId?: string;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return <button type="button" className="nf-call-action" data-tone={tone} onClick={onClick}
    disabled={disabled} aria-pressed={pressed} data-testid={testId}>
    <span className="nf-call-action-icon"><CallIcon name={name} /></span>
    <span>{children}</span>
  </button>;
}

type Display = {
  minimized: boolean;
  setMinimized(value: boolean): void;
};

function CallView({ call, peerId, peerName, state, minimized, setMinimized }: Display & {
  call: CallControls;
  peerId: string;
  peerName: string;
  state: Exclude<CallState, { kind: 'idle' | 'notice' }>;
}) {
  const { remoteStream, localStream } = call;
  const stage = useRef<HTMLElement>(null);
  useOverlayBack(!minimized,()=>setMinimized(true));
  const focus = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const remoteVideo = useRef<HTMLVideoElement>(null);
  const remoteAudio = useRef<HTMLAudioElement>(null);
  const localVideo = useRef<HTMLVideoElement>(null);
  const [remoteVisible, setRemoteVisible] = useState(false);
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const active = state.kind === 'active' ? state : null;
  const video = state.media === 'video';
  const startedAt = active?.startedAt ?? 0;
  const isActive = Boolean(active);

  useEffect(() => {
    const previous = document.activeElement;
    opener.current = previous instanceof HTMLElement ? previous : null;
    return () => {
      if (document.activeElement === document.body && opener.current?.isConnected)
        opener.current.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if ((!minimized || document.activeElement === document.body) && !stage.current?.contains(document.activeElement))
      focus.current?.focus({ preventScroll: true });
  }, [minimized,state.kind]);

  useEffect(() => {
    const element = remoteVideo.current;
    if (!element || !remoteStream) return;
    element.srcObject = remoteStream;
    return () => { element.srcObject = null; };
  }, [remoteStream]);

  useEffect(() => {
    const audio = remoteAudio.current;
    if (!audio || !remoteStream) return;
    let attached = true;
    audio.srcObject = remoteStream;
    void audio.play().then(() => {
      if (attached) setSoundBlocked(false);
    }).catch(() => {
      if (attached) setSoundBlocked(true);
    });
    return () => {
      attached = false;
      audio.srcObject = null;
    };
  }, [remoteStream]);

  useEffect(() => {
    const element = localVideo.current;
    if (!element || !localStream) return;
    element.srcObject = localStream;
    return () => { element.srcObject = null; };
  }, [localStream, isActive]);

  useEffect(() => {
    if (!startedAt) return;
    const tick = () => setElapsed(Date.now() - startedAt);
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  function handleKeys(event: KeyboardEvent<HTMLElement>) {
    if (minimized) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      setMinimized(true);
    }
    if (event.key !== 'Tab') return;
    const controls = stage.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
    if (!controls?.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const mode = video ? '视频通话' : '语音通话';
  const status = state.kind === 'incoming' ? '邀请你通话'
    : state.kind === 'outgoing' ? (state.preparing ? '正在开启设备…' : '正在呼叫…')
    : !localStream ? '正在开启设备…'
    : state.recovering ? (state.connected ? '通话中，正在恢复连接…' : '正在恢复通话…')
    : state.connected ? '已接通'
    : '连接中…';
  const visibility = isActive && video && remoteVisible;
  const endLabel = state.kind === 'incoming' ? '拒绝' : state.kind === 'outgoing' ? '取消' : '挂断';
  const endCall = state.kind === 'incoming' ? call.reject : call.hangup;

  return <section ref={stage} className="nf-call" data-testid="call-layer"
    data-minimized={minimized} data-video={visibility} data-state={state.kind}
    role={minimized ? 'region' : 'dialog'} aria-modal={minimized ? undefined : true}
    aria-label={`${peerName} · ${mode}`} onKeyDown={handleKeys}>
    {isActive && video && <video ref={remoteVideo} className="nf-call-remote" autoPlay playsInline muted
      data-testid="remote-video" onPlaying={() => setRemoteVisible(true)} aria-label="对方视频" />}
    {isActive && <audio ref={remoteAudio} autoPlay onPlaying={() => setSoundBlocked(false)} />}
    {active && video && <div className="nf-call-self" data-camera={active.cameraOn} data-front={active.facing === 'user'}>
      <video ref={localVideo} autoPlay muted playsInline aria-label="本机视频" />
      {!active.cameraOn && <CallIcon name="videoOff" size={19} />}
    </div>}
    {minimized ? <>
      <button ref={focus} type="button" className="nf-call-restore" onClick={() => setMinimized(false)} aria-label="返回通话" data-testid="restore-call">
        <span className="nf-call-mini-avatar"><Avatar id={peerId} size={34} /></span>
        <span className="nf-call-mini-copy">
          <strong>{peerName}</strong>
          <span>{active?.recovering ? status : `${mode} · ${startedAt ? formatDuration(elapsed) : status}`}</span>
        </span>
        <CallIcon name="expand" size={18} />
      </button>
      <button type="button" className="nf-call-mini-end" onClick={endCall} aria-label={endLabel}
        data-testid={active ? 'hangup' : undefined}><CallIcon name="hangup" size={20} /></button>
    </> : <>
      <div className="nf-call-header">
        <button ref={focus} type="button" className="nf-call-minimize" onClick={() => setMinimized(true)}
          aria-label="缩小通话" data-testid="minimize-call"><CallIcon name="minimize" size={20} /></button>
        <span className="nf-call-mode"><CallIcon name={video ? 'video' : 'call'} size={15} />{mode}</span>
      </div>
      <div className="nf-call-person">
        {!visibility && <div className="nf-call-orbit"><Avatar id={peerId} size={96} /></div>}
        <h2>{peerName}</h2>
        <p className="nf-call-status" role="status" data-testid={active ? 'call-status' : undefined}>
          {(active?.connected || active?.recovering) && <span className="nf-call-live-dot"
            data-recovering={active.recovering} aria-hidden="true" />}
          {status}{startedAt > 0 && <> · <span className="nf-call-duration">{formatDuration(elapsed)}</span></>}
        </p>
      </div>
      <div className="nf-call-bottom">
        {soundBlocked && <button type="button" className="nf-call-unblock" onClick={() => {
          void remoteAudio.current?.play().then(() => setSoundBlocked(false)).catch(() => undefined);
        }}><CallIcon name="sound" size={18} />开启通话声音</button>}
        {active?.feedback && <p className="nf-call-feedback" role="status">{active.feedback}</p>}
        <div className="nf-call-actions">
          {state.kind === 'outgoing' && <CallButton name="hangup" tone="decline" onClick={call.hangup}>取消</CallButton>}
          {state.kind === 'incoming' && <>
            <CallButton name="hangup" tone="decline" onClick={call.reject}>拒绝</CallButton>
            <CallButton name={video ? 'video' : 'call'} tone="answer" onClick={() => void call.accept()} testId="answer">接听</CallButton>
          </>}
          {active && <>
            <CallButton name={active.muted ? 'micOff' : 'mic'} onClick={call.toggleMute}
              disabled={!localStream} pressed={active.muted}>{active.muted ? '取消静音' : '静音'}</CallButton>
            {video && <>
              <CallButton name={active.cameraOn ? 'video' : 'videoOff'} onClick={call.toggleCamera}
                disabled={!localStream || active.switchingCamera} pressed={!active.cameraOn}>{active.cameraOn ? '关闭摄像头' : '打开摄像头'}</CallButton>
              <CallButton name="switch" onClick={() => void call.switchCamera()}
                disabled={!active.peerReady || !active.cameraOn || active.switchingCamera}>{active.switchingCamera ? '切换中…' : '切换镜头'}</CallButton>
            </>}
            <CallButton name="hangup" tone="decline" onClick={call.hangup} testId="hangup">挂断</CallButton>
          </>}
        </div>
      </div>
    </>}
  </section>;
}

export function CallLayer({ call, peerId, peerName, ...display }: Display & { call: CallControls; peerId: string; peerName: string }) {
  const { state } = call;
  if (state.kind === 'idle') return null;
  if (state.kind === 'notice') {
    return <p className="nf-call-toast" role="status" data-testid="call-toast">{state.text}</p>;
  }
  return <CallView {...display} key={state.callId} call={call} peerId={peerId} peerName={peerName} state={state} />;
}
