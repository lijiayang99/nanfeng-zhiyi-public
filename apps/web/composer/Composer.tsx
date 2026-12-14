import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { formatDuration } from '../format/formatDuration.ts';
import { ComposerIcon as Icon } from './ComposerIcon.tsx';
import { DraftPreview } from './DraftPreview.tsx';
import { IMAGE_TYPES, PHOTO_LIMIT, type MediaDraft } from './draft.ts';
import { useSendKey } from './useSendKey.ts';
import { textIssue } from './textIssue.ts';
import { Recorder } from './recorder.ts';
import './composer.css';

type ComposerProps = {
  disabled: boolean;
  onDraftChange(active: boolean): void;
  onSendText(text: string): void;
  onSendMedia(drafts: MediaDraft[]): void;
  onError(text: string): void;
  replyLabel: string | null;
  onCancelReply(): void;
  peerDuty: boolean;
  humanOnly: boolean;
  onHumanOnly(value: boolean): void;
  onCall(media: 'audio' | 'video'): void;
  canCall: boolean;
  inCall: boolean;
  video?: { canChoose:boolean; choose(file:File):void };
  videoStatus?: ReactNode;
};

const EMOJIS = [
  { name: '笑脸', values: ['😊', '🥰', '😂', '😉', '🥺', '🤭', '😳', '🫣', '🙈', '😘', '😋', '😴', '🙃', '🥹', '😌', '😭', '😮', '🤔', '😎'] },
  { name: '心意', values: ['❤️', '🤍', '🧡', '🩷', '💕', '🫶', '💌', '🤗', '🙌', '👍', '🙏', '✨', '🎉', '🎁', '🌹', '🍀'] },
  { name: '日常', values: ['☀️', '🌙', '⭐', '🌈', '☁️', '🌿', '🌷', '🌼', '🍓', '☕', '🍵', '🍰', '🐱', '🐶', '🐰', '🧸'] },
];
const HOLD_MS = 300;

function overlayOpen() {
  return !!document.querySelector('.business-page, dialog[open], [aria-modal="true"]');
}

type RecordingSession = { instance: Recorder; ready: boolean; finishing: boolean };

export function Composer({ disabled, onDraftChange, onSendText, onSendMedia, onError, replyLabel, onCancelReply,
  peerDuty, humanOnly, onHumanOnly, onCall, canCall, inCall, video, videoStatus }: ComposerProps) {
  const [text, setText] = useState('');
  const [drafts, setDrafts] = useState<MediaDraft[]>([]);
  const draft = drafts[0];
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'recording' | 'finishing'>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [panel, setPanel] = useState<'emoji' | 'tools' | null>(null);
  const [emojiGroup, setEmojiGroup] = useState(0);
  const session = useRef<RecordingSession | null>(null);
  const pending = useRef<MediaDraft[]>([]);
  const press = useRef<{ id: number; startedAt: number } | null>(null);
  const ignoreClick = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const videoInput = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLTextAreaElement>(null);
  const fontSize = useRef<HTMLSpanElement>(null);

  const [reading,setReading] = useState(false);
  const canReadImage = typeof navigator.clipboard?.read === 'function';
  const voiceActive = phase !== 'idle';
  const editing = !draft && !voiceActive;
  const hasText = Boolean(text.trim());
  const issue = textIssue(text);

  // The recorder and media actions share screen space with the text send
  // button. A second tap must not post the text behind the previous action.
  const [holdTextButton, setHoldTextButton] = useState(false);
  const wasEditing = useRef(editing);
  useLayoutEffect(() => {
    const returning = editing && !wasEditing.current;
    wasEditing.current = editing;
    if (!returning || !hasText) {
      setHoldTextButton(false);
      return;
    }
    setHoldTextButton(true);
    const timer = window.setTimeout(() => setHoldTextButton(false), 750);
    return () => window.clearTimeout(timer);
  }, [editing, hasText]);

  const dirty = hasText || !!draft || voiceActive;
  useEffect(() => { onDraftChange(dirty); }, [dirty, onDraftChange]);

  // A resize reflows long lines without revealing the caret on some phones.
  // Never change the selection or move someone editing earlier in a draft.
  useEffect(() => {
    const field = message.current;
    if (!field) return;
    const observer = new ResizeObserver(() => {
      if (document.activeElement === field && field.selectionStart === field.value.length)
        field.scrollTop = field.scrollHeight;
    });
    observer.observe(field);
    // The textarea can stay at its height limit while larger text rewraps.
    if (fontSize.current) observer.observe(fontSize.current);
    return () => observer.disconnect();
  }, [editing]);

  function replaceDrafts(next: MediaDraft[]) {
    for (const old of pending.current) if (!next.includes(old)) URL.revokeObjectURL(old.url);
    pending.current = next;
    setDrafts(next);
  }

  function movePhoto(photo: MediaDraft, direction: -1 | 1) {
    const next = [...pending.current];
    const index = next.indexOf(photo);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= next.length) return;
    next.splice(index, 1);
    next.splice(target, 0, photo);
    replaceDrafts(next);
  }

  function resetRecording() {
    session.current = null;
    press.current = null;
    setPhase('idle');
  }

  function cancelRecording() {
    session.current?.instance.cancel();
    resetRecording();
  }

  // Never keep an active recording underneath the call screen.
  useEffect(() => {
    if (inCall && session.current) cancelRecording();
  }, [inCall]);

  async function beginRecording() {
    if (disabled || inCall || session.current || pending.current.length) return;
    const active = { instance: new Recorder(), ready: false, finishing: false };
    session.current = active;
    message.current?.blur();
    setPanel(null);
    setElapsed(0);
    setPhase('requesting');
    try {
      await active.instance.start();
      if (session.current !== active) return;
      active.ready = true;
      setPhase('recording');
    } catch (error) {
      if (session.current !== active) return;
      resetRecording();
      onError(error instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(error.name)
        ? '浏览器没有麦克风权限，请在浏览器设置中允许后重试。'
        : '无法使用麦克风，请检查麦克风是否可用，或通过 HTTPS 页面重试。');
    }
  }

  async function finishRecording() {
    const active = session.current;
    if (!active || active.finishing) return;
    if (!active.ready) {
      cancelRecording();
      return;
    }
    active.finishing = true;
    setPhase('finishing');
    try {
      const clip = await active.instance.stop();
      if (session.current === active) {
        replaceDrafts([{ kind: 'audio', ...clip, url: URL.createObjectURL(clip.blob) }]);
      }
    } catch {
      if (session.current === active) onError('录音失败，请重试。');
    } finally {
      if (session.current === active) resetRecording();
    }
  }

  function startPress(event: PointerEvent<HTMLButtonElement>) {
    if (!event.isPrimary || event.button !== 0) return;
    ignoreClick.current = false;
    if (session.current || pending.current.length) return;
    event.preventDefault();
    ignoreClick.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    press.current = { id: event.pointerId, startedAt: performance.now() };
    void beginRecording();
  }

  function releasePress(event: PointerEvent<HTMLButtonElement>) {
    if (press.current?.id !== event.pointerId) return;
    const held = performance.now() - press.current.startedAt >= HOLD_MS;
    press.current = null;
    if (held) void finishRecording();
  }

  function cancelPress(event: PointerEvent<HTMLButtonElement>) {
    if (press.current?.id === event.pointerId) cancelRecording();
  }

  function openPhoto(capture: boolean) {
    const picker = input.current;
    if (!picker || disabled) return;
    picker.multiple = !capture;
    if (capture) picker.setAttribute('capture', 'environment');
    else picker.removeAttribute('capture');
    setPanel(null);
    picker.click();
  }

  const pickImages = useCallback((list: FileList | Blob[] | null) => {
    if (!list?.length || disabled || session.current || pending.current[0]?.kind === 'audio') return;
    const files = Array.from<Blob>(list);
    if (files.length + pending.current.length > PHOTO_LIMIT) {
      onError('一次最多选 9 张，已选照片保留，请减少本次选择的数量。');
      return;
    }
    const accepted = files.filter(file => IMAGE_TYPES.includes(file.type) && file.size > 0 && file.size <= 10 * 1024 * 1024);
    const skipped = files.length - accepted.length;
    if (skipped) onError(skipped + ' 张未加入，请选 10 MB 以内的 JPEG、PNG 或 WebP 图片。');
    setPanel(null);
    replaceDrafts([...pending.current, ...accepted.map(file => ({
      kind: 'image' as const, blob: file, mime: file.type, url: URL.createObjectURL(file), durationMs: null,
    }))]);
  }, [disabled,onError]);

  // A native paste supplies the files directly, without reading the system
  // clipboard on focus. After the first image the textarea is replaced by
  // a preview, so also accept subsequent pastes on the chat surface.
  useEffect(() => {
    function paste(event: ClipboardEvent) {
      const data = event.clipboardData;
      if (!data || event.defaultPrevented || disabled || session.current ||
          pending.current[0]?.kind === 'audio' || overlayOpen()) return;
      const target = event.target;
      if (target instanceof HTMLElement && target !== message.current &&
          (target.isContentEditable || target.closest('input,textarea,select,[role="textbox"]'))) return;
      const images = Array.from(data.files ?? []).filter(f=>f.type.startsWith('image/'));
      // Some embedded browsers only expose items. Do not add the same
      // clipboard image twice when both files and items are provided.
      if (!images.length) for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== 'file') continue;
        const file = item.getAsFile();
        if (file?.type.startsWith('image/')) images.push(file);
      }
      if (!images.length) return; // Plain text and links keep native paste.
      event.preventDefault();
      pickImages(images);
    }
    document.addEventListener('paste',paste);
    return ()=>document.removeEventListener('paste',paste);
  },[disabled,pickImages]);

  // Only the explicit button asks the browser to read image representations.
  async function pasteButton(event: MouseEvent<HTMLButtonElement>) {
    if (reading || disabled || !canReadImage || overlayOpen()) return;
    const button = event.currentTarget;
    const source = input.current;
    const before = pending.current;
    const active = () => button.isConnected && source && source === input.current && before === pending.current &&
      !source.disabled && !session.current && !overlayOpen();
    setReading(true);
    try {
      const items = await navigator.clipboard.read();
      const formats = items.flatMap(item=>{
        const type = IMAGE_TYPES.find(t=>item.types.includes(t));
        return type ? [{item,type}] : [];
      });
      if (!active()) return;
      if (!formats.length) return onError('请先复制图片或截图，再点粘贴图片。');
      if (formats.length + before.length > PHOTO_LIMIT) return onError('一次最多选 9 张，已选照片保留。');
      const images = await Promise.all(formats.map(({item,type})=>item.getType(type)));
      if (active()) pickImages(images);
    } catch {
      if (active()) onError('未能读取图片。请在输入框直接粘贴，或从相册选择。');
    } finally {
      if (source === input.current) setReading(false);
    }
  }

  function send() {
    if (disabled || session.current) return;
    if (pending.current.length) {
      const outgoing = pending.current;
      pending.current = [];
      setDrafts([]);
      onSendMedia(outgoing);
      return;
    }
    const value = text.trim();
    if (!value || issue || message.current?.value !== text) return;
    setText('');
    setPanel(null);
    onSendText(value);
  }

  useSendKey(message, editing && !disabled, () => {
    if (!overlayOpen() && !pending.current.length) send();
  });

  // The tools panel can stay open alongside a text draft. Keep the
  // primary control's icon, accessible name and click action together.
  const primary = voiceActive
    ? { icon: 'close', label: '取消录音', invoke: cancelRecording } as const
    : hasText
      ? { icon: 'send', label: '发送', invoke: send } as const
      : { icon: panel === 'tools' ? 'close' : 'plus', label: '更多功能',
          invoke: () => setPanel(panel === 'tools' ? null : 'tools') } as const;

  function insertText(fragment: string) {
    const field = message.current;
    if (!field || disabled) return;
    const start = field.selectionStart;
    const end = field.selectionEnd;
    field.setRangeText(fragment, start, end, 'end');
    setText(field.value);
  }

  useEffect(() => {
    if (phase !== 'recording') return;
    const start = performance.now();
    const timer = window.setInterval(() => setElapsed(performance.now() - start), 250);
    return () => window.clearInterval(timer);
  }, [phase]);

  useEffect(() => () => {
    session.current?.instance.cancel();
    session.current = null;
    for (const item of pending.current) URL.revokeObjectURL(item.url);
    pending.current = [];
  }, []);

  return <div className="composer" data-reply={!!replyLabel} onKeyDown={event => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    if (panel) setPanel(null);
    else if (draft?.kind === 'image') replaceDrafts([]);
    else if (replyLabel) onCancelReply();
  }}>
    <input className="composer-file" ref={input} type="file" multiple accept={IMAGE_TYPES.join(',')}
      tabIndex={-1} aria-hidden="true" disabled={disabled}
      onChange={event => { pickImages(event.currentTarget.files); event.currentTarget.value = ''; }} />
    {video && <input className="composer-file" ref={videoInput} type="file" accept="video/mp4,video/quicktime,.mp4,.mov"
      tabIndex={-1} aria-hidden="true" disabled={disabled}
      onChange={event => {
        const file=event.currentTarget.files?.[0];
        event.currentTarget.value='';
        if (file && !disabled) video.choose(file);
      }}/>}
    {videoStatus}
    {replyLabel && <div className="composer-context composer-reply">
      <Icon name="reply" />
      <span>{replyLabel}</span>
      <button type="button" className="composer-icon composer-dismiss" aria-label="取消回复" onClick={onCancelReply}>
        <Icon name="close" />
      </button>
    </div>}
    {(peerDuty || humanOnly) && <button type="button" className="composer-context composer-private"
      aria-pressed={humanOnly} disabled={disabled} onClick={() => onHumanOnly(!humanOnly)}>
      <Icon name="person" />
      <span>只给TA留言</span>
      <span className="composer-toggle" aria-hidden="true" />
    </button>}
    {issue && !draft && !voiceActive && <div className="text-issue" id="composer-issue" role="status">{issue}</div>}
    {draft ? <DraftPreview draft={draft} drafts={drafts} canReadImage={canReadImage} disabled={disabled} reading={reading} inCall={inCall}
      add={() => openPhoto(false)} remove={item => replaceDrafts(drafts.filter(d => d !== item))}
      move={movePhoto} paste={pasteButton} cancel={() => replaceDrafts([])} send={send} /> : <div className="composer-row">
      <button type="button" className="composer-icon composer-voice"
        disabled={disabled || inCall || phase === 'finishing'} aria-pressed={voiceActive}
        aria-label={voiceActive ? '停止录音' : '录制语音'} data-testid="record"
        onContextMenu={event => event.preventDefault()}
        onPointerDown={startPress} onPointerUp={releasePress}
        onPointerCancel={cancelPress} onLostPointerCapture={cancelPress}
        onClick={event => {
          if (event.detail > 0 && ignoreClick.current) return;
          if (session.current) void finishRecording();
          else void beginRecording();
        }}>
        <Icon name={voiceActive ? 'stop' : 'voice'} />
      </button>
      {voiceActive ? <div className="composer-recording">
        <span className="composer-record-light" aria-hidden="true" />
        <span role="status">
          {phase === 'requesting' ? '正在准备麦克风…' : phase === 'finishing' ? '正在生成语音…' : '正在录音'}
        </span>
        {phase === 'recording' && <span className="composer-record-time">{formatDuration(elapsed)}</span>}
      </div> : <div className="composer-field" data-video-tools={hasText && video ? true:undefined}>
        <span aria-hidden="true" className="composer-em" ref={fontSize} />
        <textarea ref={message} aria-label="消息" enterKeyHint="send" aria-keyshortcuts="Enter" placeholder={replyLabel ? "写回复…" : "写点什么…"} rows={1}
          aria-invalid={issue ? true : undefined} aria-describedby={issue ? "composer-issue" : undefined}
          value={text} disabled={disabled} onFocus={() => setPanel(null)}
          onChange={event => { setText(event.target.value); if (panel === 'tools') setPanel(null); }} />
        {text.length > 0 && <button type="button" className="composer-icon composer-newline"
          aria-label="换行" disabled={disabled} onMouseDown={event => event.preventDefault()}
          onClick={() => { message.current?.focus(); insertText('\n'); }}>
          <Icon name="newline" />
        </button>}
        <button type="button" className="composer-icon composer-smile" aria-label="表情" disabled={disabled}
          aria-expanded={panel === 'emoji'} aria-controls="composer-emoji"
          onClick={() => { message.current?.blur(); setPanel(panel === 'emoji' ? null : 'emoji'); }}>
          <Icon name="smile" />
        </button>
        {hasText && video && <button type="button" className="composer-icon composer-video-more" aria-label="更多功能"
          disabled={disabled} aria-expanded={panel==='tools'} aria-controls="composer-tools"
          onClick={()=>{message.current?.blur();setPanel(panel==='tools'?null:'tools');}}>
          <Icon name={panel==='tools'?'close':'plus'}/>
        </button>}
      </div>}
      <button type="button" className={`composer-icon ${voiceActive ? 'composer-neutral' : 'composer-primary'}`}
        disabled={disabled || (!voiceActive && (!!issue || holdTextButton))} aria-label={primary.label}
        aria-expanded={!voiceActive && !hasText ? panel === 'tools' : undefined}
        aria-controls={!voiceActive && !hasText ? 'composer-tools' : undefined}
        onClick={primary.invoke}>
        <Icon name={primary.icon} />
      </button>
    </div>}
    {panel === 'emoji' && <section className="composer-panel composer-emojis" id="composer-emoji" aria-label="常用表情">
      <div className="composer-emoji-groups">
        {EMOJIS.map(({ name }, index) => <button type="button" key={name}
          aria-pressed={emojiGroup === index} onClick={() => setEmojiGroup(index)}>{name}</button>)}
      </div>
      <div className="composer-emoji-grid">
        {EMOJIS[emojiGroup].values.map(emoji => <button type="button" key={emoji}
          onClick={() => insertText(emoji)}>{emoji}</button>)}
      </div>
    </section>}
    {panel === 'tools' && <section className="composer-panel composer-tools" data-paste={canReadImage} data-video={!!video}
      id="composer-tools" aria-label="更多功能">
      <button type="button" onClick={() => openPhoto(false)} aria-label="选择图片">
        <span><Icon name="photo" /></span>相册
      </button>
      {canReadImage && <button type="button" onClick={pasteButton} disabled={reading || disabled} aria-label="粘贴图片">
        <span><Icon name="paste" /></span>{reading ? '读取中…' : '粘贴图片'}
      </button>}
      <button type="button" onClick={() => openPhoto(true)}>
        <span><Icon name="camera" /></span>拍照
      </button>
      {video && <button type="button" disabled={disabled||!video.canChoose}
        onClick={()=>{setPanel(null);videoInput.current?.click();}}>
        <span><Icon name="film"/></span>选择短片
      </button>}
      <button type="button" disabled={!canCall} onClick={() => { setPanel(null); onCall('audio'); }}>
        <span><Icon name="phone" /></span>语音通话
      </button>
      <button type="button" disabled={!canCall} onClick={() => { setPanel(null); onCall('video'); }}>
        <span><Icon name="video" /></span>视频通话
      </button>
    </section>}
  </div>;
}
