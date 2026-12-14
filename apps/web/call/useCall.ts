import { useEffect, useRef, useState } from 'react';
import type { CallMedia, CallOutcome } from '../../../packages/contracts/chat.ts';
import type { ClientEvent, IceCandidate, IceServer, ServerEvent } from '../../../packages/contracts/signaling.ts';

type FacingMode = 'user' | 'environment';

export type CallState =
  | { kind: 'idle' }
  | { kind: 'outgoing'; callId: string; media: CallMedia; preparing: boolean }
  | { kind: 'incoming'; callId: string; media: CallMedia }
  | {
      kind: 'active';
      callId: string;
      media: CallMedia;
      connected: boolean;
      recovering: boolean;
      muted: boolean;
      cameraOn: boolean;
      facing: FacingMode;
      switchingCamera: boolean;
      peerReady: boolean;
      startedAt: number;
      feedback: string;
    }
  | { kind: 'notice'; text: string };

export type CallControls = ReturnType<typeof useCall>;

type Offer = Extract<ServerEvent, { type: 'call.invite' }>;
type Signal = Extract<ServerEvent, { type: 'call.signal' }>;
type ActiveState = Extract<CallState, { kind: 'active' }>;
type CallSession = {
  id: string;
  media: CallMedia;
  role: 'caller' | 'callee';
  phase: 'preparing' | 'incoming' | 'ringing' | 'joining' | 'active';
  local?: MediaStream;
  remote?: MediaStream;
  peer?: RTCPeerConnection;
  facing: FacingMode;
  switchingCamera: boolean;
  deferredInvite?: Offer;
  earlySignals: Signal[];
  candidates: IceCandidate[];
  outgoingCandidates: IceCandidate[];
  descriptionSent: boolean;
  signalingOnline: boolean;
  awaitingOffer: boolean;
  lastRestartAt: number;
  signals: Promise<void>;
  quotaTimer?: ReturnType<typeof setTimeout>;
  setupTimer?: ReturnType<typeof setTimeout>;
  recoveryTimer?: ReturnType<typeof setTimeout>;
  resumeTimer?: ReturnType<typeof setTimeout>;
};

const RECOVERY_MS = 35_000;
const RESUME_INTERVAL_MS = 4_000;
const RESTART_INTERVAL_MS = 7_000;
const RELAY_RETRY_MS = 6_500;

function candidateMatches(candidate: IceCandidate, sdp?: string) {
  return !candidate.usernameFragment || !sdp || sdp.split(/\r?\n/)
    .includes(`a=ice-ufrag:${candidate.usernameFragment}`);
}

function iceGeneration(sdp: string) {
  return sdp.split(/\r?\n/).filter(line => line.startsWith('a=ice-ufrag:')).join('\n');
}

const OUTCOME_TEXT: Record<CallOutcome, string> = {
  answered: '通话结束。',
  declined: '对方已拒绝。',
  missed: '对方未接听。',
  canceled: '通话已取消。',
  failed: '通话中断。',
};

function mediaError(error: unknown, media: CallMedia): string {
  const devices = media === 'video' ? '麦克风或摄像头' : '麦克风';
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
      return `请在浏览器设置中允许使用${devices}，然后重试。`;
    }
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') {
      return `这台设备没有可用的${devices}。`;
    }
    if (error.name === 'NotReadableError') return `${devices}可能正在被其他应用使用，请稍后重试。`;
  }
  return `无法打开${devices}，请重试。`;
}

function stopTracks(stream?: MediaStream) {
  stream?.getTracks().forEach(track => track.stop());
}

function openMedia(media: CallMedia) {
  return navigator.mediaDevices.getUserMedia({
    audio: true,
    video: media === 'video' ? { facingMode: { ideal: 'user' } } : false,
  });
}

function getFacing(track: MediaStreamTrack | undefined, fallback: FacingMode): FacingMode {
  const mode = track?.getSettings().facingMode;
  return mode === 'user' || mode === 'environment' ? mode : fallback;
}

export function useCall(options: { send(event: ClientEvent): boolean; notify(text: string): void }) {
  const [state, setState] = useState<CallState>({ kind: 'idle' });
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const current = useRef<CallSession | null>(null);
  const finished = useRef(new Set<string>());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingEnd = useRef<ClientEvent | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  function send(event: ClientEvent): boolean {
    return optionsRef.current.send(event);
  }

  function createSession(id: string, media: CallMedia, role: CallSession['role']) {
    const session: CallSession = {
      id, media, role, phase: role === 'caller' ? 'preparing' : 'incoming',
      facing: 'user', switchingCamera: false, earlySignals: [], candidates: [],
      outgoingCandidates: [], descriptionSent: false, signalingOnline: true,
      awaitingOffer: false, lastRestartAt: 0, signals: Promise.resolve(),
    };
    clearTimeout(noticeTimer.current);
    current.current = session;
    return session;
  }

  function rememberFinished(id: string) {
    const ids = finished.current;
    ids.add(id);
    if (ids.size > 16) {
      const oldest = ids.values().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
  }

  function dispose(session: CallSession) {
    current.current = null;
    clearTimeout(session.setupTimer);
    clearTimeout(session.quotaTimer);
    clearTimeout(session.recoveryTimer);
    clearTimeout(session.resumeTimer);
    session.peer?.close();
    stopTracks(session.local);
    rememberFinished(session.id);
  }

  function release(session: CallSession) {
    dispose(session);
    setLocalStream(null);
    setRemoteStream(null);
  }

  function showNotice(text: string) {
    clearTimeout(noticeTimer.current);
    setState({ kind: 'notice', text });
    noticeTimer.current = setTimeout(() => setState({ kind: 'idle' }), 4500);
  }

  function updateActive(session: CallSession, change: Partial<ActiveState>) {
    if (current.current !== session) return;
    setState(previous => previous.kind === 'active' && previous.callId === session.id
      ? { ...previous, ...change }
      : previous);
  }

  function activeState(session: CallSession): ActiveState {
    return {
      kind: 'active', callId: session.id, media: session.media, connected: false, recovering: false, muted: false,
      cameraOn: session.media === 'video' && session.local?.getVideoTracks()[0]?.readyState !== 'ended',
      facing: session.facing, switchingCamera: false, peerReady: false,
      startedAt: 0, feedback: '',
    };
  }

  function end(session: CallSession, text?: string) {
    if (current.current !== session) return;
    if (session.phase !== 'preparing') {
      const event: ClientEvent = { type: session.phase === 'incoming' ? 'call.reject' : 'call.end', callId: session.id };
      if (!send(event) && session.phase === 'active') pendingEnd.current = event;
    }
    release(session);
    if (session.deferredInvite && !finished.current.has(session.deferredInvite.callId)) {
      receiveInvite(session.deferredInvite);
      return;
    }
    if (text) showNotice(text);
    else setState({ kind: 'idle' });
  }

  function waitForConnection(session: CallSession) {
    session.setupTimer ??= setTimeout(() => end(session, '未能建立通话连接，请重试。'), 25_000);
  }

  function watchCamera(session: CallSession, track: MediaStreamTrack) {
    track.addEventListener('ended', () => {
      if (session.local?.getVideoTracks()[0] === track) {
        updateActive(session, { cameraOn: false, feedback: '摄像头已停止，可以重新打开。' });
      }
    }, { once: true });
  }

  async function attachMedia(session: CallSession) {
    try {
      const stream = await openMedia(session.media);
      if (current.current !== session) {
        stopTracks(stream);
        return false;
      }
      session.local = stream;
      const camera = stream.getVideoTracks()[0];
      session.facing = getFacing(camera, session.facing);
      if (camera) watchCamera(session, camera);
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        end(session, '麦克风已停止，通话结束。');
      }, { once: true });
      setLocalStream(stream);
      return true;
    } catch (error) {
      if (current.current !== session) return false;
      const message = mediaError(error, session.media);
      if (session.role === 'callee') send({ type: 'call.reject', callId: session.id });
      release(session);
      setState({ kind: 'idle' });
      optionsRef.current.notify(message);
      return false;
    }
  }

  async function start(media: CallMedia) {
    if (Boolean(current.current)) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      showNotice('此浏览器无法使用通话。请通过 HTTPS 或本机地址打开。');
      return;
    }
    const session = createSession(crypto.randomUUID(), media, 'caller');
    setState({ kind: 'outgoing', callId: session.id, media, preparing: true });
    if (!await attachMedia(session) || current.current !== session) return;
    if (!send({ type: 'call.invite', callId: session.id, media })) {
      release(session);
      showNotice('连接已断开，请重试。');
      return;
    }
    session.phase = 'ringing';
    setState({ kind: 'outgoing', callId: session.id, media, preparing: false });
  }

  async function accept() {
    const session = current.current;
    if (session?.phase !== 'incoming') return;
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      end(session, '此浏览器无法使用通话。请通过 HTTPS 或本机地址打开。');
      return;
    }
    session.phase = 'joining';
    setState(activeState(session));
    if (!await attachMedia(session) || current.current !== session) return;
    updateActive(session, { facing: session.facing });
    if (!send({ type: 'call.accept', callId: session.id })) {
      release(session);
      showNotice('连接已断开。');
      return;
    }
    waitForConnection(session);
  }

  function reject() {
    const session = current.current;
    if (session?.phase === 'incoming') end(session);
  }

  function hangup() {
    const session = current.current;
    if (session) end(session);
  }

  function toggleMute() {
    const session = current.current;
    const track = session?.local?.getAudioTracks()[0];
    if (!session || !track || track.readyState === 'ended') return;
    track.enabled = !track.enabled;
    updateActive(session, { muted: !track.enabled });
  }

  function toggleCamera() {
    const session = current.current;
    const track = session?.local?.getVideoTracks()[0];
    if (!session || session.switchingCamera || !track) return;
    if (track.readyState === 'ended') {
      void changeCamera(session, session.facing);
      return;
    }
    track.enabled = !track.enabled;
    updateActive(session, { cameraOn: track.enabled, feedback: '' });
  }

  function switchCamera() {
    const session = current.current;
    const track = session?.local?.getVideoTracks()[0];
    if (!session || !track?.enabled || track.readyState === 'ended') return;
    return changeCamera(session, session.facing === 'user' ? 'environment' : 'user');
  }

  async function changeCamera(session: CallSession, nextFacing: FacingMode) {
    const stream = session.local;
    const track = stream?.getVideoTracks()[0];
    const sender = session.peer?.getSenders().find(item => item.track === track);
    if (session.switchingCamera || !stream || !track || !sender) return;
    session.switchingCamera = true;
    updateActive(session, { switchingCamera: true, feedback: '' });

    const replaceCamera = async (facing: FacingMode) => {
      const next = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: facing } }, audio: false });
      const replacement = next.getVideoTracks()[0];
      try {
        if (!replacement) throw new Error('Missing video track');
        if (current.current !== session) return;
        await sender.replaceTrack(replacement);
        if (current.current !== session) return;
        track.stop();
        stream.removeTrack(track);
        stream.addTrack(replacement);
        watchCamera(session, replacement);
        session.facing = getFacing(replacement, facing);
        setLocalStream(new MediaStream(stream.getTracks()));
        updateActive(session, { facing: session.facing, cameraOn: true });
      } finally {
        for (const candidate of next.getTracks()) {
          if (current.current !== session || !stream.getTracks().includes(candidate)) candidate.stop();
        }
      }
    };

    try {
      try {
        await replaceCamera(nextFacing);
      } catch (error) {
        if (current.current !== session) return;
        // Some mobile devices can only open one camera at a time.
        if (error instanceof DOMException && (error.name === 'NotReadableError' || error.name === 'AbortError')) {
          track.stop();
          try {
            await replaceCamera(nextFacing);
          } catch (retryError) {
            if (current.current !== session) return;
            await replaceCamera(session.facing).catch(() => {
              updateActive(session, { cameraOn: false });
            });
            throw retryError;
          }
        } else {
          throw error;
        }
      }
    } catch {
      updateActive(session, {
        feedback: nextFacing === session.facing ? '无法打开摄像头。' : '无法切换摄像头。',
      });
    } finally {
      session.switchingCamera = false;
      updateActive(session, { switchingCamera: false });
    }
  }

  function isMediaConnected(peer: RTCPeerConnection) {
    return peer.connectionState === 'connected' &&
      (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed');
  }

  function trackPeerState(session: CallSession) {
    const peer = session.peer;
    if (!peer || current.current !== session) return;
    if (peer.connectionState === 'closed') {
      end(session, '连接已关闭，通话结束。');
      return;
    }
    if (peer.connectionState === 'failed' || peer.connectionState === 'disconnected' ||
        peer.iceConnectionState === 'failed' || peer.iceConnectionState === 'disconnected') {
      updateActive(session, { connected: false });
      beginRecovery(session, peer.connectionState === 'failed' || peer.iceConnectionState === 'failed' ? 0 : 1500);
      return;
    }
    if (!isMediaConnected(peer) || navigator.onLine === false) return;
    const settled = session.signalingOnline && !session.awaitingOffer && peer.signalingState === 'stable';
    if (settled) {
      clearTimeout(session.setupTimer);
      clearTimeout(session.quotaTimer);
      clearTimeout(session.recoveryTimer);
      clearTimeout(session.resumeTimer);
      session.setupTimer = session.recoveryTimer = session.resumeTimer = undefined;
    }
    setState(previous => previous.kind === 'active' && previous.callId === session.id
      ? { ...previous, connected: true, recovering: !settled, startedAt: previous.startedAt || Date.now() }
      : previous);
  }

  function beginRecovery(session: CallSession, delay = 0) {
    if (current.current !== session) return;
    updateActive(session, { recovering: true });
    session.recoveryTimer ??= setTimeout(() => end(session, '未能恢复通话连接，请重新呼叫。'), RECOVERY_MS);
    if (session.resumeTimer !== undefined || !session.signalingOnline || navigator.onLine === false) return;
    session.resumeTimer = setTimeout(() => {
      session.resumeTimer = undefined;
      if (current.current !== session || !session.signalingOnline || navigator.onLine === false) return;
      send({ type: 'call.resume', callId: session.id });
      beginRecovery(session, RESUME_INTERVAL_MS);
    }, delay);
  }

  function signalingInterrupted(session: CallSession) {
    session.signalingOnline = false;
    session.descriptionSent = false;
    session.outgoingCandidates = [];
    clearTimeout(session.resumeTimer);
    session.resumeTimer = undefined;
    beginRecovery(session);
  }

  function sendCandidate(session: CallSession, candidate: IceCandidate) {
    if (!send({ type: 'call.signal', callId: session.id, candidate })) signalingInterrupted(session);
  }

  function createPeer(session: CallSession, iceServers: IceServer[]) {
    const peer = new RTCPeerConnection({ iceServers });
    session.peer = peer;
    const stream = session.local;
    if (stream) for (const track of stream.getTracks()) peer.addTrack(track, stream);

    peer.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate || current.current !== session) return;
      const { candidate: value, sdpMid, sdpMLineIndex, usernameFragment } = candidate;
      const signal = { candidate: value, sdpMid, sdpMLineIndex, usernameFragment };
      if (session.descriptionSent && candidateMatches(signal, peer.localDescription?.sdp)) {
        sendCandidate(session, signal);
      } else if (!session.descriptionSent && session.outgoingCandidates.length < 64) {
        session.outgoingCandidates.push(signal);
      }
    };

    // A short-lived allocation can still count toward the relay limit after
    // a hangup. Give the direct path time to connect. Keep the original
    // setup deadline and use the existing caller-only recovery protocol.
    function canRetryRelay() {
      return current.current === session && session.setupTimer !== undefined &&
        session.recoveryTimer === undefined && session.signalingOnline &&
        (peer.iceConnectionState === 'new' || peer.iceConnectionState === 'checking');
    }
    function retryRelay() {
      if (!canRetryRelay()) return;
      // Don't restart while the first answer is in flight.
      if (peer.signalingState !== 'stable') {
        session.quotaTimer = setTimeout(retryRelay, 500);
        return;
      }
      beginRecovery(session);
    }
    peer.onicecandidateerror = event => {
      if (event.errorCode === 486 && session.quotaTimer === undefined && canRetryRelay()) {
        session.quotaTimer = setTimeout(retryRelay, RELAY_RETRY_MS);
      }
    };
    peer.ontrack = ({ track }) => {
      if (current.current !== session) return;
      const remote = session.remote ??= new MediaStream();
      remote.addTrack(track);
      setRemoteStream(remote);
    };

    peer.onconnectionstatechange = () => trackPeerState(session);
    peer.oniceconnectionstatechange = () => trackPeerState(session);
    updateActive(session, { peerReady: true });
    return peer;
  }

  function relayDescription(session: CallSession, peer: RTCPeerConnection) {
    const description = peer.localDescription;
    if (!description || (description.type !== 'offer' && description.type !== 'answer')) {
      throw new Error('Missing local session description');
    }
    const { sdp, type } = description;
    if (!send({ type: 'call.signal', callId: session.id, description: { type, sdp } })) {
      signalingInterrupted(session);
      return;
    }
    session.descriptionSent = true;
    for (const candidate of session.outgoingCandidates.splice(0)) {
      if (!session.descriptionSent) return;
      if (candidateMatches(candidate, sdp)) sendCandidate(session, candidate);
    }
  }

  async function sendDescription(session: CallSession, peer: RTCPeerConnection, type: 'offer' | 'answer', restart = false) {
    session.descriptionSent = false;
    const description = type === 'offer' ? await peer.createOffer({ iceRestart: restart }) : await peer.createAnswer();
    if (current.current !== session) return;
    await peer.setLocalDescription(description);
    if (current.current === session) relayDescription(session, peer);
  }

  function resumeSession(session: CallSession) {
    const peer = session.peer;
    if (!peer) return;
    session.signalingOnline = true;
    if (!session.recoveryTimer || session.resumeTimer === undefined) beginRecovery(session, RESUME_INTERVAL_MS);
    if (session.role === 'callee') {
      session.awaitingOffer = true;
      return;
    }
    enqueueSignal(session, async () => {
      if (!session.signalingOnline) return;
      const recentlySent = Date.now() - session.lastRestartAt < RESTART_INTERVAL_MS;
      // The original caller makes every offer. Retry an unanswered offer with its
      // existing ICE generation so an answer cannot be applied to a newer offer.
      if (peer.signalingState === 'have-local-offer' || (recentlySent && peer.localDescription?.type === 'offer')) {
        relayDescription(session, peer);
        session.awaitingOffer = peer.signalingState !== 'stable';
        trackPeerState(session);
      } else if (peer.signalingState === 'stable') {
        session.awaitingOffer = true;
        session.lastRestartAt = Date.now();
        await sendDescription(session, peer, 'offer', true);
      }
    });
  }

  function enqueueSignal(session: CallSession, operation: () => Promise<void>) {
    session.signals = session.signals.then(async () => {
      if (current.current === session) await operation();
    }).catch(() => {
      if (session.recoveryTimer) beginRecovery(session, RESUME_INTERVAL_MS);
      else end(session, '未能建立通话连接，请重试。');
    });
  }

  async function handleSignal(session: CallSession, event: Signal) {
    const peer = session.peer;
    if (!peer) return;
    if (event.candidate) {
      if (peer.remoteDescription && candidateMatches(event.candidate, peer.remoteDescription.sdp)) {
        await peer.addIceCandidate(event.candidate).catch(() => undefined);
      } else if (session.candidates.length < 64) {
        session.candidates.push(event.candidate);
      }
      return;
    }
    const description = event.description;
    if (!description || !session.signalingOnline) return;
    if (description.type === 'offer') {
      if (session.role !== 'callee' || peer.signalingState !== 'stable') return;
      if (peer.remoteDescription && iceGeneration(description.sdp) === iceGeneration(peer.remoteDescription.sdp)) {
        relayDescription(session, peer);
        session.awaitingOffer = false;
        trackPeerState(session);
        return;
      }
    } else if (session.role !== 'caller' || peer.signalingState !== 'have-local-offer') {
      return;
    }
    await peer.setRemoteDescription(description);
    const candidates = session.candidates.splice(0);
    for (const candidate of candidates) {
      if (current.current !== session) return;
      if (candidateMatches(candidate, description.sdp)) await peer.addIceCandidate(candidate).catch(() => undefined);
    }
    if (current.current !== session) return;
    if (description.type === 'offer') await sendDescription(session, peer, 'answer');
    session.awaitingOffer = false;
    trackPeerState(session);
  }

  function receiveInvite(event: Offer) {
    if (finished.current.has(event.callId)) return;
    const session = current.current;
    if (session?.phase === 'ringing' && session.role === 'caller') {
      // The server admits one invitation when both users call at once.
      session.deferredInvite = event;
      return;
    }
    if (session?.phase === 'preparing') release(session);
    else if (session) return;
    createSession(event.callId, event.media, 'callee');
    setState({ kind: 'incoming', callId: event.callId, media: event.media });
  }

  function connectionLost() {
    const session = current.current;
    if (!session) return;
    if (session.phase === 'active' && session.peer) {
      signalingInterrupted(session);
    } else {
      release(session);
      showNotice('连接已断开，通话结束。');
    }
  }

  function connectionRestored() {
    if (pendingEnd.current && send(pendingEnd.current)) pendingEnd.current = null;
    const session = current.current;
    if (!session?.peer || session.signalingOnline) return;
    session.signalingOnline = true;
    session.awaitingOffer = true;
    beginRecovery(session);
  }

  function handleEvent(event: ServerEvent) {
    if (event.type === 'call.invite') {
      receiveInvite(event);
      return;
    }
    if (event.type === 'call.finished') {
      rememberFinished(event.callId);
    }
    const session = current.current;
    if (!('callId' in event) || !session || session.id !== event.callId) return;
    switch (event.type) {
      case 'call.accepted':
        if (session.phase !== 'ringing' && session.phase !== 'joining') return;
        if (session.role === 'caller') setState(activeState(session));
        session.phase = 'active';
        waitForConnection(session);
        try {
          const peer = createPeer(session, event.iceServers);
          if (session.role === 'caller') enqueueSignal(session, () => sendDescription(session, peer, 'offer'));
          for (const signal of session.earlySignals.splice(0)) {
            enqueueSignal(session, () => handleSignal(session, signal));
          }
        } catch {
          end(session, '未能建立通话连接，请重试。');
        }
        return;
      case 'call.resumed':
        resumeSession(session);
        return;
      case 'call.signal':
        if (session.peer) enqueueSignal(session, () => handleSignal(session, event));
        else session.earlySignals.push(event);
        return;
      case 'call.finished':
        release(session);
        showNotice(OUTCOME_TEXT[event.outcome]);
        return;
      case 'call.error': {
        release(session);
        const waiting = session.deferredInvite;
        if (event.code === 'busy' && waiting && !finished.current.has(waiting.callId)) {
          receiveInvite(waiting);
          return;
        }
        showNotice(session.phase === 'active' ? '通话已结束。'
          : event.code === 'offline' ? '对方当前不在线。'
          : event.code === 'busy' ? '对方正在通话中。' : '通话发起失败，请重试。');
      }
    }
  }

  useEffect(() => {
    const recheck = () => {
      const session = current.current;
      if (!session?.peer || document.visibilityState === 'hidden') return;
      trackPeerState(session);
      if (session.recoveryTimer) beginRecovery(session);
    };
    const offline = () => {
      if (current.current?.peer) beginRecovery(current.current);
    };
    window.addEventListener('online', recheck);
    window.addEventListener('offline', offline);
    window.addEventListener('pageshow', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('online', recheck);
      window.removeEventListener('offline', offline);
      window.removeEventListener('pageshow', recheck);
      document.removeEventListener('visibilitychange', recheck);
      clearTimeout(noticeTimer.current);
      if (current.current) dispose(current.current);
    };
  }, []);

  return {
    state, remoteStream, localStream, start, accept, reject, hangup,
    toggleMute, toggleCamera, switchCamera, connectionLost, connectionRestored, handleEvent,
  };
}
