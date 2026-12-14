import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ApiError, transcribeVoice } from '../api.ts';
import './voice-words.css';

const OPEN_DELAY_MS = 750;

function explain(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.status) {
      case 404: case 410: return '这条语音已经无法读取。';
      case 415: case 422: return '暂时不支持这段录音的格式。';
      case 429: return '转写暂忙，请稍等片刻再试。';
      case 503: return '家中电脑暂时无法转写，请稍后再试。';
      case 504: return '转写超时，请稍后再试。';
    }
  }
  return '暂时没能转成文字，请稍后再试。';
}

export function TranscribeVoice({seq,scope,exit}:{seq:number;scope:string;exit():void}) {
  const pending = useRef<AbortController>(null);
  const description = useId();
  const [armed,setArmed] = useState(false);
  const [busy,setBusy] = useState(false);
  const [text,setText] = useState('');
  const [error,setError] = useState('');
  useLayoutEffect(() => {
    // A second tap at the message menu's old coordinates cannot authorize
    // the newly visible transcription, including after foreground checks.
    setArmed(false);
    const opening = window.setTimeout(()=>setArmed(true),OPEN_DELAY_MS);
    return () => {
      window.clearTimeout(opening);
      pending.current?.abort();
      pending.current = null;
    };
  }, [seq,scope]);

  async function convert() {
    if (!armed || pending.current || text || document.hidden) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError('');
    try {
      const result = await transcribeVoice(seq,scope,controller.signal);
      if (controller.signal.aborted || document.hidden) return;
      if (!result || typeof result !== 'object') throw Error('Invalid transcription');
      const {seq:returnedSeq,text:words} = result as Record<string,unknown>;
      if (returnedSeq !== seq || typeof words !== 'string' || !words.trim() || words.length > 4000)
        throw Error('Invalid transcription');
      setText(words);
    } catch (failure) {
      if (controller.signal.aborted || document.hidden) return;
      if (failure instanceof ApiError && failure.status === 401) exit();
      else setError(explain(failure));
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return <div className="voice-words" role="group" aria-label="语音转文字">
    {!text && <>
      <small id={description}>点按后，仅将这条语音交给家中电脑识别。</small>
      <button type="button" aria-describedby={description} disabled={!armed||busy} onClick={()=>void convert()}>
        <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 10v4m4-8v12m4-15v8m4-5v5m4-2v2M12 15h9m-9 4h7" />
        </svg>
        {busy?'正在转写…':error?'重新转文字':'转文字'}
      </button>
    </>}
    <div role="status">
      {text ? <p className="voice-words-text" dir="auto" tabIndex={0}>{text}</p> :
        error && <p>{error}</p>}
    </div>
    {text && <small>识别结果可能有误。关闭后清除。</small>}
  </div>;
}
