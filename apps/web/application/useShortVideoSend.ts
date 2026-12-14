import {inspectVideoSource} from '../../../packages/contracts/mp4.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Message } from '../../../packages/contracts/chat.ts';
import { VIDEO_INPUT_BYTES } from '../../../packages/contracts/video-upload.ts';
import { createVideoUpload, VideoUploadError } from './videoUpload.ts';
import { createVideoUploadHttpTransport, type VideoSendReceipt } from './videoUploadHttp.ts';

type Phase = 'preview'|'uploading'|'sending'|'checking'|'cancelling'|'paused'|'failed'|'cancel-pending';
type Draft = {
  file:File; previewMime:'video/mp4'|'video/quicktime'; previewed:boolean;
  phase:Phase; offset:number; uploadId?:string; duration?:number;
  previewError?:string; issue?:string; terminal?:boolean;
};
type Attempt = {
  lifetime:AbortController; work?:AbortController; upload:ReturnType<typeof createVideoUpload>;
  http:ReturnType<typeof createVideoUploadHttpTransport>; draft:Draft;
  ready:boolean; submitted:boolean; cancelRequested:boolean;
};
type Result = { text:string; seq?:number };

const formats = '请选择标准色彩（SDR）的 MOV 或 MP4 短片。支持 H.264、HEVC，有声时需 AAC。';

function sendIssue(error:unknown) {
  const code = error instanceof VideoUploadError ? error.code : 'transport';
  switch (code) {
    case 'gone':
    case 'not_found': return {text:'这次短片暂存已失效，请移除后重新选择。',terminal:true};
    case 'checksum': return {text:'短片校验失败，请移除后重新选择原文件。',terminal:true};
    case 'invalid':
    case 'wrong_file': return {text:formats,terminal:true};
    case 'invalid_file': return {text:'短片的格式或文件内容不符合要求。'+formats,terminal:true};
    case 'crypto_unavailable': return {text:'此浏览器暂不能发送短片。',terminal:true};
    case 'busy':
    case 'capacity':
    case 'storage': return {text:'短片暂时未确认，稍后可重试。'};
    default: return {text:'还没确认是否已发送，可以核对或重试。'};
  }
}

export function useShortVideoSend({memberId,recalled,scope,visible,online,messages,expired,notice}:{
  memberId:string; recalled?:ReadonlySet<number>; scope?:string; visible:boolean; online:boolean; messages?:Message[];
  expired():void; notice(text:string):void;
}) {
  const enabled = (memberId==='a'||memberId==='b') && !!scope && /^[A-Za-z0-9_-]{43}$/.test(scope);
  const allowed = enabled && visible && online;
  const permit = useRef(allowed);
  permit.current = allowed;
  const attempt = useRef<Attempt>(null);
  const pickerSelection = useRef<File>(null);
  const [draft,setDraft] = useState<Draft>();
  const [open,setOpen] = useState(false);
  const [result,setResult] = useState<Result>();

  const paint=useCallback((a:Attempt, patch:Partial<Draft>)=>{
    if (attempt.current!==a) return;
    a.draft={...a.draft,...patch};
    setDraft(a.draft);
  },[]);
  function finish(a:Attempt,next?:Result) {
    if (attempt.current!==a) return;
    attempt.current=null;
    a.lifetime.abort();
    a.work?.abort();
    setDraft(undefined);
    setOpen(false);
    setResult(next);
  }
  const pause=useCallback((a:Attempt)=>{
    if (!a.work) return;
    a.work.abort();
    a.work=undefined;
    paint(a,{phase:a.cancelRequested?'cancel-pending':'paused',
      issue:a.cancelRequested?'尚未收到取消回执。':undefined});
  },[paint]);
  const interrupt=useCallback((close=true)=>{
    permit.current=false;
    if (attempt.current) pause(attempt.current);
    if (close) setOpen(false);
  },[pause]);

  useLayoutEffect(() => {
    if (!visible) setOpen(false);
    if (!allowed && attempt.current) pause(attempt.current);
  },[visible,allowed,pause]);
  useLayoutEffect(() => () => {
    attempt.current?.lifetime.abort();
    attempt.current?.work?.abort();
    attempt.current=null;
    pickerSelection.current=null;
    setOpen(false);
    setDraft(undefined);
    setResult(undefined);
  },[memberId,scope]);

  useEffect(() => {
    const a=attempt.current;
    const requestId=a?.http.getRequestId();
    const id=a?.upload.getUploadId();
    if (!allowed || !a?.submitted || !requestId || !id) return;
    const receipt=messages?.find(message=>message.speakerId===memberId && message.clientMessageId===requestId &&
      (message.clip?.id===id || message.recalled));
    if (receipt) finish(a,receipt.recalled?{text:'短片已撤回。'}:{text:'短片已发送。',seq:receipt.seq});
  },[allowed,memberId,messages]);

  useLayoutEffect(()=>{
    const seq=result?.seq;
    if (seq && (recalled?.has(seq) || messages?.some(m=>m.seq===seq && m.recalled)))
      setResult({text:'短片已撤回。'});
  },[messages,recalled,result?.seq]);

  function choose(file:File) {
    if (!enabled || !scope || (memberId!=='a'&&memberId!=='b')) return;
    // Native file pickers can background the document. Wait for the original
    // login to be visible and verified before showing the newly selected file.
    if (!visible || document.hidden) {pickerSelection.current=file;return;}
    if (attempt.current) {setOpen(true);return;}
    if (!file.size || file.size>VIDEO_INPUT_BYTES) {
      notice('请选择 24 MB 以内的 MOV 或 MP4 短片。');
      return;
    }
    const name=file.name.toLowerCase();
    const quickTime=name.endsWith('.mov');
    if (!quickTime && !name.endsWith('.mp4')) { notice(formats); return; }
    const previewMime=quickTime?'video/quicktime':'video/mp4';
    const suppliedMime=file.type.toLowerCase();
    if (suppliedMime && suppliedMime!=='application/octet-stream' && suppliedMime!==previewMime) {
      notice('文件名与文件类型不一致，请选择原始 MOV 或 MP4 短片。');
      return;
    }
    const lifetime=new AbortController();
    const http=createVideoUploadHttpTransport({memberId,scope});
    const upload=createVideoUpload(http,lifetime.signal,next=>{
      const a=attempt.current;
      if (a?.upload!==upload) return;
      a.ready=next.ready;
      paint(a,{offset:next.offset,uploadId:next.id});
    },bytes=>{
      const reject=()=>{throw new VideoUploadError('invalid_file');};
      if (inspectVideoSource(bytes,reject).quickTime!==quickTime) reject();
    });
    const next:Draft={file,previewMime,previewed:false,phase:'preview',offset:0};
    attempt.current={lifetime,upload,http,draft:next,ready:false,submitted:false,cancelRequested:false};
    setResult(undefined);
    setDraft(next);
    setOpen(true);
  }
  useEffect(()=>{
    if (!visible || document.hidden || !pickerSelection.current) return;
    const file=pickerSelection.current;
    pickerSelection.current=null;
    choose(file);
  },[visible]);

  function preview(file:File, duration?:number, frame=false) {
    const a=attempt.current;
    if (a?.draft.file!==file || a.draft.phase!=='preview' || a.draft.previewError) return;
    if (duration===undefined || !Number.isFinite(duration) || duration<=0)
      paint(a,{previewed:false,previewError:'此浏览器无法预览这段短片。请选择可播放的短片，例如 H.264 编码的 MP4。'});
    else if (duration>30) paint(a,{previewError:'短片最多 30 秒，请裁剪后重新选择。'});
    else if (a.draft.duration!==duration || (frame&&!a.draft.previewed)) paint(a,{duration,previewed:frame||a.draft.previewed});
  }
  const resetPreview=useCallback((file:File)=>{
    const a=attempt.current;
    if (a?.draft.file===file && a.draft.phase==='preview' && a.draft.previewed) paint(a,{previewed:false});
  },[paint]);

  function run(a:Attempt, phase:Phase, task:(signal:AbortSignal,current:()=>boolean)=>Promise<void>) {
    if (!permit.current || document.hidden || attempt.current!==a || a.work) return;
    const work=new AbortController();
    a.work=work;
    const current=()=>attempt.current===a && a.work===work && !work.signal.aborted && permit.current;
    paint(a,{phase,issue:undefined});
    void task(work.signal,current).catch(error=>{
      if (!current()) return;
      if (error instanceof VideoUploadError && (error.code==='unauthorized'||error.code==='session_changed')) {
        expired();
        return;
      }
      const {text,terminal}=sendIssue(error);
      const issue=a.cancelRequested?'尚未收到取消回执。':
        !a.submitted&&!terminal?'短片上传未完成，可以按已确认的位置重试。':text;
      paint(a,{phase:a.cancelRequested?'cancel-pending':'failed',issue,terminal});
    }).finally(()=>{if(a.work===work)a.work=undefined;});
  }

  function applyReceipt(a:Attempt, receipt:VideoSendReceipt) {
    if (receipt.state==='sent') { finish(a,{text:'短片已发送。',seq:receipt.seq}); return; }
    if (receipt.state==='recalled') { finish(a,{text:'短片已撤回。'}); return; }
    if (receipt.state==='cancelled') { finish(a,{text:'已取消短片发送。'}); return; }
    if (a.cancelRequested) {
      paint(a,{phase:'cancel-pending',issue:'尚未收到取消回执。'});
    } else paint(a,{phase:'paused',issue:'还没收到发送确认，可以重试。'});
  }

  function submit() {
    const a=attempt.current;
    if (!a || a.cancelRequested || a.draft.terminal || a.draft.previewError || !a.draft.previewed) return;
    run(a,a.ready?'sending':'uploading',async(signal,current)=>{
      if (!a.ready) await a.upload.send(a.draft.file,signal);
      const id=a.upload.getUploadId();
      if (!id || !current()) return;
      a.submitted=true;
      paint(a,{phase:'sending'});
      try {
        const receipt=await a.http.delivery(id,'POST',signal);
        if (current()) applyReceipt(a,receipt);
      } catch(error) {
        if (!current()) return;
        const code=error instanceof VideoUploadError?error.code:'transport';
        if (code!=='conflict' && code!=='gone' && code!=='transport' && code!=='invalid_progress') throw error;
        // The first POST may already have committed. Check the original ticket once.
        let receipt:VideoSendReceipt;
        try { receipt=await a.http.delivery(id,'GET',signal); }
        catch(checkError) {
          if (checkError instanceof VideoUploadError && checkError.code==='unauthorized') throw checkError;
          throw error;
        }
        if (current()) applyReceipt(a,receipt);
      }
    });
  }

  function check() {
    const a=attempt.current;
    const id=a?.upload.getUploadId();
    if (!a || !id) return;
    run(a,'checking',async(signal,current)=>{
      const receipt=await a.http.delivery(id,'GET',signal);
      if (current()) applyReceipt(a,receipt);
    });
  }

  function cancel() {
    const a=attempt.current;
    if (!a || !visible || document.hidden) return;
    if (!a.upload.didBegin()) {
      finish(a);
      return;
    }
    if (a.draft.phase==='cancelling') return;
    a.cancelRequested=true;
    a.upload.stop();
    pause(a);
    if (!a.draft.uploadId) {
      // A lost creation response has no addressable ticket and was never submitted.
      paint(a,{phase:'cancel-pending',issue:'尚未收到取消回执。未完成的暂存会到期清理。'});
      return;
    }
    if (!permit.current) {
      paint(a,{phase:'cancel-pending',issue:'尚未收到取消回执。'});
      return;
    }
    run(a,'cancelling',async(signal,current)=>{
      const id=a.draft.uploadId!;
      try {
        await a.http.abandon(id,signal);
        if (current()) finish(a,{text:'已取消短片发送。'});
      } catch(error) {
        if (!current()) return;
        if (error instanceof VideoUploadError && (error.code==='unauthorized'||error.code==='session_changed')) throw error;
        const receipt=await a.http.delivery(id,'GET',signal);
        if (current()) applyReceipt(a,receipt);
      }
    });
  }

  function dismissDraft() {
    const a=attempt.current;
    if (!a) return;
    if (a.cancelRequested && a.draft.terminal) {
      finish(a,{text:'已结束等待，取消结果未确认。'});
      return;
    }
    if (!a.upload.didBegin() || a.draft.terminal || (a.cancelRequested && !a.draft.uploadId)) finish(a);
  }

  const busy=draft?.phase==='uploading'||draft?.phase==='sending'||draft?.phase==='checking'||draft?.phase==='cancelling';
  return { enabled,visible,online,open,draft,result,busy,submit,check,cancel,choose,preview,resetPreview,dismissDraft,interrupt,
    canChoose:enabled&&visible&&!draft, needsCancel:draft?.phase==='cancel-pending',
    show:()=>{if(visible && attempt.current)setOpen(true);},
    minimize:()=>setOpen(false), dismissResult:()=>setResult(undefined) };
}
export type ShortVideoSend = ReturnType<typeof useShortVideoSend>;
