import { albumImageUrl } from './pages/LibraryAlbum.tsx';
import { useActiveAlbum } from './pages/useActiveAlbum.ts';
import { Rewrite } from './pages/Rewrite.tsx';
import {usePortraitPhotos} from './room/portraitPhotos.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { Anniversary } from '../../packages/contracts/anniversary.ts';
import type { Look, Message, Room } from '../../packages/contracts/chat.ts';
import type { ContextTarget } from '../../packages/contracts/context.ts';
import type { DutyMode, DutyState, LampProfile } from '../../packages/contracts/duty.ts';
import { dutyPause, type PauseResult } from './room/dutyPause.ts';
import type { Moment, MomentInput } from '../../packages/contracts/moments.ts';
import { matchesWishReceipt, type WishChange, type WishReceipt } from '../../packages/contracts/wishes.ts';
import type { AlbumPhoto } from '../../packages/contracts/album.ts';
import { ApiError, request } from './api.ts';
import { CallLayer } from './call/CallLayer.tsx';
import { useCall } from './call/useCall.ts';
import { Composer } from './composer/Composer.tsx';
import { ShortVideoDraft, ShortVideoDraftStatus } from './composer/ShortVideoDraft.tsx';
import type { MediaDraft } from './composer/draft.ts';
import { connect, type Connection } from './live.ts';
import { ImageViewer, summary } from './messages.tsx';
import { useMailReminder } from './pages/Mailbox.tsx';
import { useMailPrivacy, type MailLeaveRequest } from './pages/MailPrivacyBoundary.tsx';
import { PageContent } from './navigation/PageContent.tsx';
import { OverlayBack } from './navigation/overlayBack.ts';
import { useNotificationOpen } from './navigation/useNotificationOpen.ts';
import { useNavigator } from './navigation/useNavigator.ts';
import { useDelivery } from './application/useDelivery.ts';
import { useShortVideoSend } from './application/useShortVideoSend.ts';
import type { SessionTextOutbox } from './application/textOutboxSession.ts';
import { BusinessPage } from './navigation/BusinessPage.tsx';
import { Greeting } from './pages/Greeting.tsx';
import { RoomMenu, Rail } from './navigation/RoomMenu.tsx';
import { Sheet } from './navigation/Sheet.tsx';
import { fullPage, type SheetPage } from './navigation/pages.ts';
import { useReadReceipts } from './receipts.ts';
import { MessageActions } from './room/MessageActions.tsx';
import { RoomFrame } from './room/RoomFrame.tsx';
import { ShortVideoViewer } from './room/ShortVideo.tsx';
import { Timeline, type OpenImage, type TimelineView } from './room/Timeline.tsx';
import { Topbar } from './room/Topbar.tsx';
import { initialLook } from './room/look.ts';
import { useRoomWallpaper, useWallpaperImage, visibleWallpaper, WallpaperLayer } from './room/wallpaper.tsx';

const authError = (error: unknown) => error instanceof ApiError && error.status === 401;

export function ApplicationShell({ room, textOutbox, onExit }: { room: Room; textOutbox?: SessionTextOutbox; onExit(): void }) {
  const { me, peer } = room;
  const {photos,sync:syncPhotos,save:savePhoto}=usePortraitPhotos(me.id);
  const prefKey = 'nanfeng:look:' + me.id;
  const [look, setLook] = useState(() => room.look ?? initialLook(prefKey));
  const saves = useRef(Promise.resolve());
  const lookVersion=useRef(0);
  async function syncLook(){
    const token=++lookVersion.current;
    try {
      await saves.current;
      const current=await request<Room>('room');
      if(token===lookVersion.current && current.me.id===me.id && current.look)setLook(current.look);
    } catch { /* refresh on the next reconnect */ }
  }
  function saveLook(next: Look) {
    ++lookVersion.current;
    setLook(next);
    try { localStorage.setItem(prefKey, JSON.stringify(next)); } catch { /* Server is authoritative. */ }
    saves.current = saves.current.then(async () => {
      await request('me/look', { method:'PUT', body:JSON.stringify(next), keepalive:true });
    }).catch(() => setNotice('外观未同步到服务器，请稍后重新选择。'));
  }
  useEffect(() => {
    // Import a previous device preference only when the account has none.
    if (!room.look) {
      try { if (localStorage.getItem(prefKey)) saveLook(initialLook(prefKey)); } catch { /* private browsing */ }
    }
  }, [room, prefKey]);
  const [view, setView] = useState<TimelineView>();
  const [status, setStatus] = useState<Connection>('connecting');
  const [online, setOnline] = useState(room.peerOnline);

  const [viewer, setViewer] = useState<(OpenImage & {activeAlbumId?:string; storyId?:string; removed?:boolean; requestRemoval?():void}) | null>(null);
  const [recalled, setRecalled] = useState<ReadonlySet<number>>(() => new Set());
  const [confirmRecall, setConfirmRecall] = useState(false);
  const [rewrite,setRewrite]=useState<{text:string;humanOnly:boolean}>();
  const editingSeq=useRef<number|null>(null);
  const [recalling, setRecalling] = useState(false);
  const [loading, setLoading] = useState(false);
  const [miniCall, setMiniCall] = useState<string>();
  const [hasDraft, setHasDraft] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [notice, setNotice] = useState('');
  const nav=useNavigator();
  const [clipViewer, setClipViewer] = useState<{id:string; seq:number; route:typeof nav.current} | null>(null);
  const closeClip = useCallback(() => setClipViewer(null), []);
  const page=nav.current.page;
  const context=nav.current.context;
  const contextRef=useRef(context);
  contextRef.current=context;
  useEffect(()=>{ setViewer(null); }, [page, context]);
  useEffect(()=>{if(page!=='rewrite')setRewrite(undefined);},[page]);
  const pageRef=useRef(page);
  pageRef.current=page;
  function setPage(next:SheetPage|null) {
    if(next===null) nav.back(!context,true);
    else nav.go(next);
  }
  const [initialSources,setInitialSources]=useState<Message[]>([]);
  const [initialAlbumPhotos,setInitialAlbumPhotos]=useState<AlbumPhoto[]>([]);
  const [storyRevision,setStoryRevision]=useState(0);
  const [wishRevision,setWishRevision]=useState(0);
  const [todayRevision,setTodayRevision]=useState(0);
  const [albumRevision,setAlbumRevision]=useState(0);
  const [orderRevision,setOrderRevision]=useState(0);
  const [setRevision,setSetRevision]=useState(0);
  const [searchRevision, setSearchRevision] = useState(0);
  const invalidateSearch = useCallback(() => {
    setSearchRevision(revision => revision + 1);
    setViewer(current => current?.archived ? null : current);
  }, []);
  const [ideaRevision,setIdeaRevision]=useState(0);
  const [treasureRevision,setTreasureRevision]=useState(0);
  const [favoriteRevision,setFavoriteRevision]=useState(0);
  const route=nav.current;
  const journal=route.journal??=(initialSources.length || initialAlbumPhotos.length ? {kind:'memory'} : {});
  const librarySession=route.library??={};
  function startStory(messages: Message[]){
    setInitialSources(messages);
    setInitialAlbumPhotos([]);
    nav.go('moments');
  }
  function startAlbumStory(photos: AlbumPhoto[]){
    setInitialSources([]);
    setInitialAlbumPhotos(photos);
    nav.go('moments');
  }
  useEffect(()=>{
    if(page!=='moments') {
      setInitialSources([]);
      setInitialAlbumPhotos([]);
    }
  },[page]);
  const [selected, setSelected] = useState<Message>();
  const [reply, setReply] = useState<Message>();
  const [humanOnly, setHumanOnly] = useState(false);
  const [calendar, setCalendar] = useState<Anniversary>();
  const [mailRevision,setMailRevision]=useState(0);
  const [videoScopeAvailable,setVideoScopeAvailable]=useState(!!room.videoScope);
  const [transcriptionAvailable,setTranscriptionAvailable]=useState(!!room.transcriptionScope);
  const sameLogin=useCallback((current:Room)=>{
    const videoMatches=current.videoScope===room.videoScope;
    const transcriptionMatches=current.transcriptionScope===room.transcriptionScope;
    setVideoScopeAvailable(!!room.videoScope&&videoMatches);
    setTranscriptionAvailable(!!room.transcriptionScope&&transcriptionMatches);
    return (!room.videoScope || !current.videoScope || videoMatches) &&
      (!room.transcriptionScope || !current.transcriptionScope || transcriptionMatches);
  },[room.videoScope,room.transcriptionScope]);
  const mailPrivacy=useMailPrivacy(me.id,onExit,sameLogin);
  const [transcriptionOnline,setTranscriptionOnline]=useState(()=>navigator.onLine!==false);
  useLayoutEffect(()=>{
    if (!room.transcriptionScope) return;
    function offline() { flushSync(()=>setTranscriptionOnline(false)); }
    function online() {
      if (transcriptionOnline || navigator.onLine===false) return;
      mailPrivacy.retry();
      setTranscriptionOnline(true);
    }
    window.addEventListener('offline',offline);
    window.addEventListener('online',online);
    return ()=>{
      window.removeEventListener('offline',offline);
      window.removeEventListener('online',online);
    };
  },[room.transcriptionScope,transcriptionOnline,mailPrivacy.retry]);
  const [wallpaperRevision,setWallpaperRevision]=useState(0);
  const wallpaper=useRoomWallpaper(me.id,mailPrivacy.verified,wallpaperRevision+albumRevision,onExit);
  const activeWallpaper=wallpaper.view?.personal.value ?? wallpaper.view?.shared.value ?? null;
  const wallpaperImage=useWallpaperImage(activeWallpaper?.kind==='photo'?activeWallpaper.id:undefined,onExit,albumRevision);
  const mailHeaderLeave=useRef<MailLeaveRequest>(null);
  const mailOnline=mailPrivacy.verified && status==='live';
  const reminder=useMailReminder(mailOnline,onExit,mailRevision+'-'+calendar?.revision);
  const [items, setItems] = useState<Moment[]>();
  useActiveAlbum(viewer?.activeAlbumId ? [viewer.activeAlbumId] : [], albumRevision, removed=>{
    setViewer(image=>image?.activeAlbumId && removed.has(image.activeAlbumId) ? {...image,removed:true} : image);
  }, error=>{ if (authError(error)) onExit(); });
  useLayoutEffect(()=>{
    if (viewer?.storyId && !items?.some(item=>item.id===viewer.storyId &&
        item.albumPhotoIds?.some(id=>viewer.src===albumImageUrl(id)))) setViewer(null);
  },[items, viewer]);
  const momentVersion = useRef(0);
  const [perspectiveRevision, setPerspectiveRevision] = useState(0);
  const appliedMomentVersion = useRef(0);
  const [duty, setDuty] = useState<DutyState>();
  const [pauseResult, setPauseResult] = useState<PauseResult>();
  const pauseSaving = useRef(false);
  const paused = dutyPause(duty)?.paused === true;
  const [dutyUnavailable,setDutyUnavailable] = useState(false);
  const [profileResult,setProfileResult] = useState<'saved'|'uncertain'>();
  const [busy, setBusy] = useState(false);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const [focus, setFocus] = useState<number>();
  const timeline = useRef<HTMLElement>(null);
  const liveScroll = useRef(0);
  const wasContext = useRef(false);
  const follow = useRef(true);
  const last = useRef<number>(undefined);
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  const live = useRef<ReturnType<typeof connect> | null>(null);
  const confirmContextRecall = useCallback((seq: number) => live.current?.recall([seq]), []);
  const queue=useDelivery(live,onExit,setNotice,textOutbox);
  const {outgoing,sendItem}=queue;
  const generation = useRef(0);
  const dutyChecking = useRef(true);
  // Until the room confirms the switch, even a delayed text is for people only.
  function privateSend() {
    return paused || !duty || dutyUnavailable || dutyChecking.current || status !== 'live';
  }
  const call = useCall({ send: event => live.current?.send(event) ?? false, notify: setNotice });
  const callRef = useRef(call);
  callRef.current = call;
  const callId = 'callId' in call.state ? call.state.callId : undefined;
  const minimized = !!callId && miniCall === callId;
  const canCall = online && status === 'live' && (call.state.kind === 'idle' || call.state.kind === 'notice');
  const shortVideo=useShortVideoSend({memberId:me.id,recalled,scope:room.videoScope,online:status==='live',
    visible:videoScopeAvailable&&mailPrivacy.verified&&!callId&&!loggingOut,messages:view?.messages,expired:onExit,notice:setNotice});
  const interruptVideo=shortVideo.interrupt;
  function startCall(media:'audio'|'video') {
    interruptVideo();
    void call.start(media);
  }
  const videoDraft=!!shortVideo.draft;
  const unsent = hasDraft || outgoing.length > 0 || !!rewrite?.text.trim() || videoDraft;
  useEffect(() => {
    if (!unsent) return;
    function warn(event: BeforeUnloadEvent) {
      if (!videoDraft && !hasDraft && !rewrite?.text.trim() && outgoing.every(item =>
        !item.media && textOutbox?.isDurable(item.clientMessageId))) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload',warn);
    return () => window.removeEventListener('beforeunload',warn);
  }, [unsent,videoDraft,hasDraft,rewrite,outgoing,textOutbox]);
  const loadClip = mailPrivacy.verified && status === 'live' && !loggingOut;
  const playClip = loadClip && !callId;
  const activeClip = playClip && clipViewer?.route === route && !recalled.has(clipViewer.seq) ? clipViewer : null;
  useLayoutEffect(() => {
    if (clipViewer && !activeClip) closeClip();
  }, [clipViewer, activeClip, closeClip]);
  function openClip(message: Message) {
    if (!playClip || document.hidden || !message.clip || message.recalled || recalled.has(message.seq)) return;
    for (const audio of document.querySelectorAll<HTMLAudioElement>('.voice audio, .history-window audio')) audio.pause();
    setClipViewer({id:message.clip.id,seq:message.seq,route});
  }

  useLayoutEffect(() => {
    if (viewer?.seq!==undefined && recalled.has(viewer.seq)) setViewer(null);
    if (reply && recalled.has(reply.seq)) setReply(undefined);
    if (selected && recalled.has(selected.seq)) {
      setSelected(undefined);
      if (page === 'actions' && editingSeq.current!==selected.seq) setPage(null);
    }
  }, [recalled, viewer, reply, selected, page]);

  async function recall(m: Message, edit=false) {
    if (recalling) return;
    if(edit)editingSeq.current=m.seq;
    setRecalling(true);
    try {
      await request('room/messages/' + m.seq, { method: 'DELETE' });
      if(edit && pageRef.current==='actions' && m.body && !m.clip && m.speakerId===me.id && m.origin==='human' && m.bodyType==='text'){
        setRewrite({text:m.body,humanOnly:m.replyPolicy==='human-only'});
        nav.replace('rewrite');
      }
      live.current?.recall([m.seq]);
    } catch (error) {
      if(edit&&pageRef.current==='actions')nav.back(true,true);
      fail(error, '未能撤回，请检查网络后重试。');
    } finally { editingSeq.current=null;setRecalling(false); }
  }

  useReadReceipts(timeline, live, status === 'live' && !page && !viewer && !activeClip && !context && (!callId || minimized), view?.messages);

  function fail(error: unknown, text: string) {
    if (authError(error)) onExit();
    else setNotice(text);
  }
  function acceptDate(value: Anniversary) {
    setCalendar(old => old && old.revision > value.revision ? old : value);
  }
  async function refreshDate() {
    try { acceptDate(await request<Anniversary>('room/anniversary')); }
    catch (error) { if (authError(error)) onExit(); }
  }
  async function saveDate(value: Anniversary) {
    setBusy(true);
    try {
      acceptDate(await request<Anniversary>('room/anniversary', { method: 'PUT', body: JSON.stringify(value) }));
      if(pageRef.current==='anniversary')nav.back();
    } catch (error) {
      void refreshDate();
      fail(error, error instanceof ApiError && error.status === 409 ? '日期已更新，请核对后再保存。' : '未能保存纪念日，请重试。');
    } finally { setBusy(false); }
  }
  async function refreshMoments() {
    const version = ++momentVersion.current;
    try {
      const result = await request<Moment[]>('room/moments');
      if (version > appliedMomentVersion.current) {
        appliedMomentVersion.current = version;
        setItems(result);
      }
    } catch(error) {
      if (authError(error) || version === momentVersion.current) fail(error, '暂时打不开时光簿，请稍后重试。');
    }
  }
  async function writeMoment(input: MomentInput | Pick<Moment,'id'|'revision'>, method:'PUT'|'DELETE', creationId?: string) {
    setBusy(true);
    const withAlbum = method==='PUT' && 'albumPhotoIds' in input;
    try {
      const version = momentVersion.current;
      const path = creationId ? 'room/moments/create' : withAlbum ? 'room/moments/with-album' : 'room/moments';
      const saved = await request<Moment[]>(path, {method,body:JSON.stringify({...input, creationId})});
      // Another refresh may already have observed a later edit or deletion.
      if (version !== momentVersion.current) void refreshMoments();
      else {
        appliedMomentVersion.current = ++momentVersion.current;
        setItems(saved);
      }
      return true as const;
    } catch(error) {
      if (authError(error)) onExit();
      else void refreshMoments();
      if (error instanceof ApiError && error.status === 404) return '服务版本已变化，请先复制草稿再刷新。';
      if (error instanceof ApiError && error.momentError === 'perspectives_protected') return '这条回忆还留着视角。请在回忆详情分别收回或清除各自的视角。';
      if (error instanceof ApiError && error.status === 409) return '记录或配图已有变化，请核对最新记录。';
      return creationId
        ? '还没收到保存确认。可以直接重试这份草稿，不会重复创建。'
        : '暂时无法确认更改，请核对最新记录。';
    } finally { setBusy(false); }
  }
  async function saveWish(change: WishChange): Promise<WishReceipt | string> {
    try {
      const receipt = await request<unknown>('room/wishes', { method: 'PUT', body: JSON.stringify(change) });
      if (!matchesWishReceipt(change, receipt)) return '保存结果与提交不符，请核对后重试。';
      if (change.action === 'record') void refreshMoments();
      return receipt;
    } catch (error) {
      if (authError(error)) onExit();
      if (error instanceof ApiError && error.status === 404) return '此服务版本暂未提供共同心愿，草稿仍在本页。';
      if (error instanceof ApiError && error.status === 409) return change.action === 'record'
        ? '心愿或配图已有变化，也可能是时光簿已写满。草稿仍在本页，请核对后重试。'
        : change.action === 'save' && change.revision === 0
          ? '请核对最新列表。若上次保存的心愿已被移除，请先复制草稿，退出编辑后另建心愿。'
          : '心愿已有变化或列表已满，请核对最新状态。';
      return '还没收到保存确认。可以直接重试原提交。';
    }
  }
  useEffect(()=>{ if (page === 'moments' || page==='us' || page === 'duty') {
    if (page === 'moments' || page==='us') void refreshMoments();
    else { setProfileResult(undefined); setPauseResult(undefined); void refreshDuty(); }
  } },[page]);
  function acceptDuty(next: DutyState) {
    setDuty(current => {
      if (!current) return next;
      const previous = dutyPause(current);
      const incoming = dutyPause(next);
      if (current.profile.revision > next.profile.revision ||
          (previous && incoming && previous.pauseRevision > incoming.pauseRevision)) return current;
      return next;
    });
  }
  async function refreshDuty() {
    const version = ++generation.current;
    dutyChecking.current = true;
    try {
      const state = await request<DutyState>('room/duty');
      if (version === generation.current) {
        acceptDuty(state);
        setDutyUnavailable(false);
      }
    } catch (error) { if (authError(error)) onExit(); else if (version === generation.current) setDutyUnavailable(true); }
    finally { if (version === generation.current) dutyChecking.current=false; }
  }
  async function changePause(wanted: boolean) {
    const current = dutyPause(duty);
    if (!current || busy || dutyUnavailable || pauseSaving.current || current.paused === wanted) return;
    pauseSaving.current = true;
    setBusy(true);
    setPauseResult(undefined);
    try {
      const saved = await request<DutyState>('room/duty/pause', {
        method: 'PUT', body: JSON.stringify({ paused: wanted, pauseRevision: current.pauseRevision }),
      });
      const resolved = dutyPause(saved);
      if (resolved?.paused !== wanted || resolved.pauseRevision <= current.pauseRevision) {
        setPauseResult('uncertain');
      } else acceptDuty(saved);
    } catch (error) {
      if (authError(error)) onExit();
      else setPauseResult(error instanceof ApiError && error.status === 409 ? 'conflict' :
        error instanceof ApiError && error.status === 404 ? 'unsupported' : 'uncertain');
    } finally {
      pauseSaving.current = false;
      setBusy(false);
      void refreshDuty();
    }
  }
  async function changeDuty(update: { mode: DutyMode; note?: string } | LampProfile) {
    if (pauseSaving.current || (paused && 'mode' in update)) return;
    setBusy(true); setNotice('');
    setProfileResult(undefined);
    try {
      const revision = 'mode' in update && update.mode !== 'off' ? dutyPause(duty)?.pauseRevision : undefined;
      const input = revision === undefined ? update : { ...update, pauseRevision: revision };
      const data = await request<DutyState>('me/' + ('mode' in update ? 'duty' : 'lamp'), { method: 'PUT', body: JSON.stringify(input) });
      acceptDuty(data);
      if (!('mode' in update)) setProfileResult('saved');
      else if (!page && !dutyPause(data)?.paused) setNotice(data.me.active ? '小灯已上岗，再点一次即可关灯' : '已关灯，离线满 3 分钟后自动上岗');
    } catch (error) {
      if (!('mode' in update)) {
        if (authError(error)) onExit();
        else setProfileResult('uncertain');
      } else fail(error, '未能更改值班状态，请检查网络后重试。');
    }
    finally { setBusy(false); void refreshDuty(); }
  }

  useEffect(() => {
    const handle = connect({
      recalls: setRecalled,
      update(messages, older) {
        setView({ messages, older });
        const seq = messages.at(-1)?.seq ?? 0;
        const received = last.current === undefined ? 0 : seq - last.current;
        if (received > 0 && (!follow.current || contextRef.current)) setUnread(n => n + received);
        last.current = seq;
        const accepted = new Set(messages.filter(m => m.speakerId === me.id).map(m => m.clientMessageId));
        queue.accepted(accepted,true);
      },
      connection(state) {
        setStatus(state);
        if (state === 'retrying') { interruptVideo(false); callRef.current.connectionLost(); }
        if (state === 'live') {
          void queue.resumeText();
          setIdeaRevision(value => value + 1);
          setTreasureRevision(value => value + 1);
          setFavoriteRevision(value => value + 1);
          setAlbumRevision(value => value + 1);
          if (pageRef.current === 'moments') setPerspectiveRevision(value => value + 1);
          if (pageRef.current === 'moments') setWishRevision(value => value + 1);
          if (pageRef.current === 'us') setTodayRevision(value => value + 1);
          callRef.current.connectionRestored();
          void refreshDuty();
          void refreshDate();
          if (pageRef.current==='moments' || pageRef.current==='us') void refreshMoments();
          void syncLook();void syncPhotos();
        }
      },
      expired: onExit,
      event(event) {
        if (event.type === 'anniversary') { acceptDate(event.value); return; }
        if (event.type === 'presence') { setOnline(event.peerOnline); return; }
        if (event.type === 'moments') { setStoryRevision(n=>n+1); void refreshMoments(); return; }
        if (event.type === 'perspectives') { if (pageRef.current === 'moments') setPerspectiveRevision(value => value + 1); return; }
        if (event.type === 'wishes') { if (pageRef.current === 'moments') setWishRevision(value => value + 1); return; }
        if (event.type === 'today') { if (pageRef.current === 'us') setTodayRevision(value => value + 1); return; }
        if (event.type === 'wallpaper') { setWallpaperRevision(value=>value+1); return; }
        if (event.type === 'album') {
          if (event.notes) setStoryRevision(n=>n+1);
          else if (event.orderVersion) setOrderRevision(value => value + 1);
          else setAlbumRevision(n=>n+1);
          return;
        }
        if (event.type === 'duty') { void refreshDuty(); return; }
        if(event.type==='appearance'){void syncLook();void syncPhotos();return;}
        if (event.type === 'mail') { setMailRevision(n=>n+1); return; }
        if (event.type === 'photoSets') { setSetRevision(n=>n+1); return; }
        if (event.type === 'ideas') { setIdeaRevision(n=>n+1); return; }
        if (event.type === 'treasures') { setTreasureRevision(n=>n+1); return; }
        if (event.type === 'favorite') {
          setFavoriteRevision(value => value + 1);
          return;
        }
        if (event.type === 'call.invite') {
          // Keep the photo editor mounted in memory while the call owns the screen.
          setViewer(image=>image?.activeAlbumId ? image : null);
          closeClip();
          interruptVideo();
        }
        callRef.current.handleEvent(event);
      },
    });
    live.current = handle;
    return () => { live.current = null; handle.close(); };
  }, [me.id, onExit, textOutbox, closeClip, interruptVideo]);

  useEffect(() => {
    if (!notice) return;
    const id = setTimeout(() => setNotice(''), 4200);
    return () => clearTimeout(id);
  }, [notice]);
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      const el = timeline.current;
      if (follow.current && el && !contextRef.current && !fullPage(pageRef.current)) el.scrollTop = el.scrollHeight;
    });
    if (timeline.current) observer.observe(timeline.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = timeline.current;
    if (!el) return;
    if (context) { wasContext.current = true; anchor.current = null; return; }
    if (wasContext.current) {
      wasContext.current = false;
      el.scrollTop = follow.current ? el.scrollHeight : liveScroll.current;
      return;
    }
    if (anchor.current) {
      el.scrollTop += anchor.current.node.getBoundingClientRect().top - anchor.current.top;
      anchor.current = null;
    } else if (follow.current && !fullPage(page)) el.scrollTop = el.scrollHeight;
  }, [view, outgoing, context, page]);
  useLayoutEffect(() => {
    if (!focus) return;
    const row = document.getElementById('msg-' + focus);
    if (row) { row.scrollIntoView({ block: 'center' }); row.classList.add('highlight'); }
    const timer = setTimeout(() => { row?.classList.remove('highlight'); setFocus(undefined); }, 1800);
    return () => { row?.classList.remove('highlight'); clearTimeout(timer); };
  }, [focus]);

  function enqueue(text:string|null,media:MediaDraft[]=[]){
    follow.current=true;
    if (context) goLatest();
    queue.enqueue(text,media,reply,humanOnly || privateSend());
    setReply(undefined);setHumanOnly(false);
  }

  async function loadOlder() {
    if (loading || !live.current) return;
    setLoading(true);
    try {
      await live.current.loadOlder(() => {
        const list = timeline.current;
        if (!list) return;
        const top = list.getBoundingClientRect().top;
        const node = [...list.querySelectorAll<HTMLElement>('li[id],li.archive-entry')].find(row => row.getBoundingClientRect().bottom > top);
        if (node) anchor.current = { node, top: node.getBoundingClientRect().top };
      });
    } catch (error) { fail(error, '暂时无法读取更早消息，请重试。'); }
    finally { setLoading(false); }
  }
  async function locate(seq: number) {
    if (context) { locateSearch({ kind: 'message', seq }); return; }
    if(!view?.messages.some(m=>m.seq===seq)){
      nav.go('history',seq);
      return;
    }
    if(page)nav.go(null);
    follow.current = false;
    try {
      if (await live.current?.reveal(seq)) setFocus(seq);
      else setNotice('暂时找不到这条消息。');
    } catch (error) { fail(error, '暂时无法定位消息，请重试。'); }
  }
  function locateSearch(target: ContextTarget) {
    if (!context && timeline.current) liveScroll.current = timeline.current.scrollTop;
    follow.current = false;
    setAway(true);
    nav.goContext(target);
  }
  useNotificationOpen(route, me.id, () => {
    if (loggingOut || (callId && !minimized)) return;
    if (viewer || activeClip || document.querySelector('[data-keep-open="true"], .draft-photo-viewer[open]') ||
        (page && !fullPage(page) && page !== 'menu' && page !== 'devices')) {
      setNotice('已保留当前操作，完成后可回到聊天。');
      return;
    }
    anchor.current = null;
    setFocus(undefined);
    goLatest(true);
  }, onExit, setNotice);
  function goLatest(keepSource = false) {
    follow.current = true;
    setAway(false);
    setUnread(0);
    if (keepSource && (page || context)) nav.go(null);
    else if (context) nav.back(true, true);
    else if (timeline.current) timeline.current.scrollTop = timeline.current.scrollHeight;
  }
  async function favorite(m: Message) {
    setPage(null);
    const handle=live.current;
    if (!handle) return;
    try {
      const updated=await handle.setFavorite(m.seq,!m.favorite);
      if (live.current!==handle || !updated) return;
      if (updated==='unconfirmed') setNotice('已提交，暂时无法核对最新收藏状态。');
      else setNotice(m.favorite ? '已取消收藏' : '已保存到我的收藏');
    } catch (error) { if (live.current===handle) fail(error, '未能更新收藏，请重试。'); }
  }
  async function copy(m: Message) {
    try { await navigator.clipboard.writeText(summary(m)); setNotice('已复制'); }
    catch { setNotice('浏览器未允许复制，可长按文字手动选择。'); }
    setPage(null);
  }
  async function logout() {
    setLoggingOut(true);
    interruptVideo();
    queue.pauseText();
    try { await request('session', { method: 'DELETE' }); onExit(); }
    catch (error) { fail(error, '未能退出，请联网后重试。'); setLoggingOut(false); queue.unpauseText(); }
  }
  function openPage(next:SheetPage) {
    if (page===next || nav.intercept.current?.())return;
    setNotice('');
    nav.go(next);
  }
  function greet(text:string) {
    follow.current=true;
    queue.enqueue(text,[],undefined,true);
    setPage(null);
  }
  const attribution = (m: Message) => (m.speakerId === me.id ? '我' : peer.name) + (m.origin === 'ai' ? ' · AI' : '') + '：' + summary(m);
  function focusComposer() {
    document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus();
  }
  function startReply(message: Message) {
    setReply(message);
    setPage(null);
    requestAnimationFrame(focusComposer);
  }
  function showActions(message: Message) {
    setConfirmRecall(false);
    setSelected(message);
    setPage('actions');
  }
  function onTimelineScroll() {
    const el = timeline.current;
    if (!el || context || fullPage(page)) return;
    liveScroll.current = el.scrollTop;
    const bottom = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
    follow.current = bottom;
    setAway(!bottom);
    if (bottom) setUnread(0);
  }
  const toast = notice && <button className="snack" role="alert" onClick={() => setNotice('')}>{notice}</button>;
  const content=!page?null:
    page==='rewrite' ? !rewrite ? null : <Rewrite value={rewrite} intercept={nav.intercept}
      change={setRewrite} discard={()=>setPage(null)} submit={text=>{
        queue.enqueue(text,[],undefined,rewrite.humanOnly || privateSend());
        setRewrite(undefined);
        setPage(null);
      }} /> :
    page==='greet' ? <Greeting send={greet} /> :
    page === 'menu' ? <RoomMenu unsent={unsent} resume={()=>nav.back(true)} room={room} open={openPage} logout={()=>void logout()} busy={loggingOut}/> : page === 'actions' ?
        <MessageActions key={selected?.seq} ideaIdentity={mailPrivacy} ideaRevision={ideaRevision} treasureRevision={treasureRevision} online={status==='live'} expired={onExit}
          transcriptionScope={transcriptionAvailable&&transcriptionOnline&&mailPrivacy.verified&&status==='live'&&!callId&&!loggingOut&&
            selected&&!recalled.has(selected.seq)?room.transcriptionScope:undefined}
          shared={()=>{setPage(null);setNotice('已分享到共同珍藏');}} message={selected && (view?.messages.find(item=>item.seq===selected.seq) ?? selected)} label={attribution} meId={me.id} confirmRecall={confirmRecall} recalling={recalling}
          onMemory={m=>startStory([m])} onConfirmRecall={setConfirmRecall} onRecall={(message,edit) => void recall(message,edit)} onReply={startReply}
          onFavorite={message => void favorite(message)} onCopy={message => void copy(message)} /> :
        <PageContent page={page} data={{
          mail:{online:mailOnline,expired:onExit,revision:mailRevision,reminder,peer:peer.name,intercept:nav.intercept,privacy:mailPrivacy,
            headerLeave:mailHeaderLeave,leave:home=>nav.back(home,true)},
          photoSets:{room,online:status==='live',expired:onExit,revision:setRevision,albumRevision,orderRevision,intercept:nav.intercept,view:setViewer},
          ideas:{room,identity:mailPrivacy,session:librarySession.ideas??={},online:status==='live',expired:onExit,revision:ideaRevision,recalled,locate:seq=>void locate(seq)},
          treasures:{room,session:librarySession.treasures??={},online:status==='live',expired:onExit,revision:treasureRevision,recalled,locate:seq=>void locate(seq)},
          history:{seq:route.seq??1,room,recalled,open:setViewer,loadClip,playClip,openClip,onExit},
          us:{room,items,calendar,open:openPage,openWishes:()=>nav.goJournal('wish'),openFeed:()=>nav.go('moments',undefined,undefined,{kind:'memory',photoFeed:true}),greet:()=>openPage('greet'),albumRevision:albumRevision+orderRevision,todayRevision,onExit},
          devices: { room, expired: onExit },
          library: { session:librarySession, searchRevision, favoriteRevision, room, locate: seq => void locate(seq), locateSearch, view: setViewer, recalled },
          album: { room, openSets:()=>openPage('photoSets'), intercept:nav.intercept, leave:()=>nav.back(false,true), session:librarySession.album??={}, view:setViewer, onMemory:startAlbumStory, revision:albumRevision, orderRevision },
          anniversary: { value: calendar, busy, save: value => void saveDate(value), reload: () => void refreshDate() },
          duty: { state: duty, busy, unavailable:dutyUnavailable, result:profileResult, change: update => void changeDuty(update),
            pause: wanted => void changePause(wanted), pauseResult,
            save: profile => void changeDuty(profile), reload: () => void refreshDuty() },
          style: { room, look, photos,savePhoto,change: saveLook, wallpaper:{memberId:me.id,settings:wallpaper,
            verified:mailPrivacy.verified,verify:mailPrivacy.retry,albumRevision,orderRevision,onExit,
            activePhotoUnavailable:!!(wallpaperImage?.missing||wallpaperImage?.failed)} },
          moments: { room, journal, body:nav.body, initialSources, initialAlbumPhotos, intercept:nav.intercept, items, busy, save: (item, creationId) => writeMoment(item, 'PUT', creationId),
            remove: item => writeMoment({ id: item.id, revision: item.revision }, 'DELETE'), reload: () => void refreshMoments(), perspectiveRevision, wishRevision, saveWish, onExit },
        }} />;
  return <OverlayBack.Provider value={nav.registerOverlay}><RoomFrame photos={photos} look={look} menu={<Rail open={openPage} settings={()=>openPage('menu')}/>}>
    <main className="chat" inert={fullPage(page)} aria-hidden={fullPage(page)} aria-label="聊天室">
      <Topbar peer={peer} status={status} online={online} duty={duty} busy={busy} canCall={canCall}
        openUs={()=>openPage('us')} openMenu={() => openPage('menu')} openDuty={() => setPage('duty')}
        toggleDuty={() => duty ? void changeDuty({ mode: duty.me.active ? 'off' : 'always' }) : void refreshDuty()}
        stopDuty={() => void changeDuty({ mode: 'off' })} startCall={startCall} />
      {!page&&mailPrivacy.verified&&reminder.data?.due&&<button className="mail-nudge" onClick={()=>openPage('mail')}>纪念日提醒 · 去信箱看看</button>}
      <Timeline source={!page && nav.hasParent && <button className="source-return" onClick={()=>nav.back()}>‹ 返回刚才浏览的位置</button>}
        background={visibleWallpaper(activeWallpaper,wallpaperImage?.src)&&<WallpaperLayer choice={activeWallpaper} src={wallpaperImage?.src}/>}
        invalidateSearch={invalidateSearch} confirmRecall={confirmContextRecall}
        room={room} listRef={timeline} view={view} context={context} recalled={recalled} onExit={onExit}
        latest={()=>goLatest()} outgoing={outgoing} loading={loading}
        away={away} unread={unread} toast={!page && toast} onScroll={onTimelineScroll}
        loadOlder={() => void loadOlder()} browseDays={()=>openPage('search')} focusComposer={focusComposer} showImage={setViewer}
        loadClip={loadClip && !fullPage(page)} playClip={playClip} openClip={openClip}
        showActions={showActions} greet={()=>openPage('greet')} locate={seq => void locate(seq)} retry={sendItem}
        cancel={queue.cancel} />
      <Composer onDraftChange={setHasDraft} inCall={call.state.kind !== 'idle' && call.state.kind !== 'notice'} disabled={!view} onSendText={text => enqueue(text)} onSendMedia={media => enqueue(null, media)} onError={setNotice}
        replyLabel={reply ? attribution(reply) : null} onCancelReply={() => setReply(undefined)} peerDuty={!paused && (!online || !!duty?.peer.active)}
        humanOnly={humanOnly} onHumanOnly={setHumanOnly} onCall={startCall} canCall={canCall}
        video={shortVideo.enabled&&videoScopeAvailable?shortVideo:undefined}
        videoStatus={<ShortVideoDraftStatus send={shortVideo} locate={seq=>void locate(seq)}/>}/>
    </main>
    {page && (fullPage(page) ?
      <BusinessPage page={page} body={nav.body}
        back={()=>{if(page!=='mail')nav.back();else if(!mailHeaderLeave.current?.())nav.back(false,true);}}
        close={()=>{if(page!=='mail')nav.back(true);else if(!mailHeaderLeave.current?.(true))nav.back(true,true);}}>
        {content}{toast}
      </BusinessPage> :
      <Sheet suspended={!!callId && !minimized} resumeCall={minimized ? ()=>setMiniCall(undefined) : undefined} key={page} page={page} close={()=>nav.back(true)} back={nav.hasParent?()=>nav.back():undefined}>
        {content}{toast}
      </Sheet>)}
    {viewer && <ImageViewer src={viewer.src} key={viewer.src}
      requestRemoval={page==='images' && viewer.activeAlbumId && !viewer.removed ? viewer.requestRemoval : undefined}
      suspended={!!callId&&!minimized} resumeCall={minimized ? ()=>setMiniCall(undefined) : undefined}
      album={viewer.activeAlbumId?{id:viewer.activeAlbumId,removed:viewer.removed,room,revision:albumRevision+storyRevision,exit:onExit}:undefined} locate={page==='images'&&viewer.seq!==undefined?()=>{setViewer(null);if(viewer.seq!==undefined)void locate(viewer.seq);}:undefined} onClose={() => setViewer(null)} />}
    {activeClip && <ShortVideoViewer key={activeClip.id} id={activeClip.id} onClose={closeClip} onExit={onExit} />}
    {shortVideo.visible && shortVideo.open && videoDraft && !page && !viewer && !activeClip && <ShortVideoDraft send={shortVideo}/>}
    <CallLayer minimized={minimized} setMinimized={mini=>setMiniCall(mini ? callId : undefined)} call={call} peerId={peer.id} peerName={peer.name} />
  </RoomFrame></OverlayBack.Provider>;
}
