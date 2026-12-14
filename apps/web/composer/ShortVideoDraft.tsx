import { useLayoutEffect, useRef } from 'react';
import type { ShortVideoSend } from '../application/useShortVideoSend.ts';
import { formatDuration } from '../format/formatDuration.ts';
import { useOverlayBack } from '../navigation/overlayBack.ts';
import { stopVideo } from '../stop-video.ts';
import { ComposerIcon as Icon } from './ComposerIcon.tsx';
import './short-video-draft.css';

const phaseText = {
  preview:'',uploading:'正在上传短片…',sending:'正在处理并发送…',checking:'正在核对发送结果…',
  cancelling:'正在取消…',paused:'短片已暂停。',failed:'短片未确认。','cancel-pending':'尚未收到取消回执。',
};

export function ShortVideoDraftStatus({ send, locate }: { send:ShortVideoSend; locate(seq:number):void }) {
  if (!send.visible) return null;
  if (send.result) return <section className="clip-draft-status" aria-label="短片发送结果">
    <span role="status">{send.result.text}</span>
    {send.result.seq!==undefined && <button type="button" onClick={()=>{
      locate(send.result!.seq!);send.dismissResult();
    }}>查看短片消息</button>}
    <button type="button" aria-label="清除短片结果" onClick={send.dismissResult}><Icon name="close"/></button>
  </section>;
  if (!send.draft || send.open) return null;
  return <div className="clip-draft-status"><button type="button" onClick={send.show}>
    {send.busy ? phaseText[send.draft.phase] : send.needsCancel ? '查看取消结果' : '继续处理短片'}
  </button></div>;
}

export function ShortVideoDraft({ send }: { send:ShortVideoSend }) {
  const dialog=useRef<HTMLDialogElement>(null);
  const player=useRef<HTMLVideoElement>(null);
  const draft=send.draft!;
  const file=draft.file;
  const mime=draft.previewMime;
  const previewing=draft.phase==='preview';
  const resetPreview=send.resetPreview;
  useOverlayBack(true,send.minimize);

  useLayoutEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>element?.close();
  },[]);
  useLayoutEffect(()=>{
    const element=player.current;
    if (!previewing || !element) return;
    resetPreview(file);
    const src=URL.createObjectURL(file.type===mime?file:file.slice(0,file.size,mime));
    element.src=src;
    return ()=>{
      stopVideo(element);
      URL.revokeObjectURL(src);
    };
  },[file,mime,previewing,resetPreview]);

  function frameReady(element:HTMLVideoElement) {
    if (element===player.current && element.videoWidth && element.videoHeight && element.readyState>=2)
      send.preview(file,element.duration,true);
  }

  const cancellation=send.needsCancel||draft.phase==='cancelling';
  const noTransport=previewing && !draft.uploadId;
  const canSend=send.online&&!send.busy&&!cancellation&&!draft.terminal&&draft.previewed;
  const canCheck=send.online&&!send.busy&&!!draft.uploadId&&draft.phase!=='preview';
  return <dialog ref={dialog} className="clip-draft-dialog" aria-label="待发送短片" data-keep-open="true"
    onCancel={event=>{event.preventDefault();send.minimize();}} onClick={event=>{if(event.target===event.currentTarget)send.minimize()}}>
    <section className="clip-draft-content">
      <header>
        <h2>待发送短片</h2>
        <button type="button" aria-label="收起短片" className="round" onClick={send.minimize} autoFocus><Icon name="close"/></button>
      </header>
      {previewing && <div className="clip-draft-preview">
        <video ref={player} controls playsInline preload="auto" aria-label="本机短片预览"
          disablePictureInPicture disableRemotePlayback controlsList="nodownload noremoteplayback nofullscreen"
          onLoadedMetadata={event=>{
            const el=event.currentTarget;
            send.preview(file,el.videoWidth&&el.videoHeight?el.duration:undefined);
          }}
          onLoadedData={event=>frameReady(event.currentTarget)}
          onPlaying={event=>frameReady(event.currentTarget)}
          onError={event=>{if(event.currentTarget.hasAttribute('src'))send.preview(file);}}/>
      </div>}
      <p className="clip-draft-details">
        {draft.duration!==undefined&&<span>{formatDuration(draft.duration*1000)}</span>}
        <span>{(file.size/(1024*1024)).toFixed(1)} MB</span>
        {noTransport&&!draft.previewError&&<span>只发给对方</span>}
      </p>
      {draft.phase==='uploading'&&<progress value={draft.offset} max={file.size} aria-label="短片上传进度"/>}
      {(draft.previewError||draft.issue||phaseText[draft.phase]||!send.online||
        (noTransport&&draft.duration!==undefined&&!draft.previewed))&&<p className="clip-draft-feedback" role="status">
        {draft.previewError || draft.issue || (!send.online ? '连接恢复后可继续。' :
          phaseText[draft.phase] || '点按播放器预览后可发送。')}
      </p>}
      <footer className="clip-draft-actions">
        {!cancellation && !draft.terminal && !draft.previewError && <button type="button" className="primary" disabled={!canSend}
          onClick={()=>{player.current?.pause();send.submit();}}>
          {draft.phase==='preview'?'发送短片':'重试发送'}
        </button>}
        {draft.phase==='preview' || (draft.terminal&&!cancellation) ?
          <button type="button" className="option" onClick={send.dismissDraft}>移除短片</button> :
          <button type="button" className="option" disabled={draft.phase==='cancelling'||(!send.online&&send.needsCancel)}
            onClick={send.cancel}>{cancellation?'重试取消':'取消发送'}</button>}
        {canCheck&&<button type="button" className="option" onClick={send.check}>核对结果</button>}
        {send.needsCancel&&(!draft.uploadId||draft.terminal)&&<button type="button" className="option" onClick={send.dismissDraft}>结束等待</button>}
      </footer>
    </section>
  </dialog>;
}
