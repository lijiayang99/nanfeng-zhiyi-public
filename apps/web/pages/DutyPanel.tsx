import { useEffect, useState } from 'react';
import type { DutyState, LampProfile } from '../../../packages/contracts/duty.ts';
import { Icon } from '../art.tsx';
import { dutyPause, type PauseResult } from '../room/dutyPause.ts';

export function DutyPanel({ state, change, busy, reload, save, unavailable, result, pause, pauseResult }: {
  unavailable: boolean; result?: 'saved'|'uncertain';
  state?: DutyState; change(update: { mode: 'off' | 'hour' | 'always'; note?: string }): void;
  busy: boolean; reload(): void; save(profile:LampProfile):void;
  pause(paused: boolean): void; pauseResult?: PauseResult;
}) {
  const [note, setNote] = useState(state?.note ?? '');
  const [draft, setDraft] = useState<LampProfile>();
  const [editingNote,setEditingNote] = useState(false);
  useEffect(() => {
    if (!state) return;
    if (!editingNote) setNote(state.note ?? '');
    else if (note.trim()===(state.note ?? '')) setEditingNote(false);
  }, [state,editingNote,note]);
  useEffect(() => {
    if (draft && state && draft.revision !== state.profile.revision &&
        draft.nickname.trim() === state.profile.nickname && draft.learning === state.profile.learning) {
      setDraft(undefined);
    }
  }, [state, draft]);
  if (!state) return <button className="option" onClick={reload}>重新读取值班状态</button>;
  const { me, peer, profile } = state;
  const pauseState = dutyPause(state);
  const paused = pauseState?.paused === true;
  const pauseUnsupported = !pauseState || pauseResult === 'unsupported';
  const stale = draft && draft.revision !== profile.revision;
  const active = stale ? profile : draft ?? profile;
  const { nickname, learning } = active;
  return <div className="duty-info">
    <section className="duty-pause">
      <button type="button" role="switch" aria-checked={paused} aria-label="暂停双方小灯" disabled={busy || unavailable || pauseUnsupported}
        onClick={() => pause(!paused)}><span><Icon name="lamp" size={19} />暂停双方小灯</span><span className="duty-pause-track" aria-hidden="true" /></button>
      <p role="status">{pauseUnsupported ? '当前服务暂不支持暂停设置。' : pauseResult === 'uncertain' ? '未收到更改确认，请核对当前状态。' :
        pauseResult === 'conflict' ? '状态可能已由对方更新，请核对后重试。' : paused ? '离线也不回复，语气学习已暂停。恢复时，已离线满 3 分钟的小灯会重新上岗。' : '暂停后双方的小灯都休息，离线也不回复，并暂停语气学习。'}</p>
    </section>
    {!paused && <><div className={'lamp-card' + (me.active ? ' lit' : '')}><Icon name="lamp" size={38} solid={me.active} /><div>
      <h3>{me.active ? '我的小灯亮着' : '离线时，小灯会自动上岗'}</h3>
      <p>{me.active ? '已手动开启。可随时关灯，离线后重新上线也会自动关闭。' : '所有设备连续离线满 3 分钟才会自动亮灯。任何一台重新上线就关灯。在线时可手动开启。'}</p>
    </div></div>
    {peer.active && <p>对方的小灯在值班。选「只给TA留言」可以跳过自动回复。</p>}
    <p>{state.cloud ? '小灯用 OpenCode Go 接话。只发送这次允许回复的文字、你的称呼和语气摘要、相关且已选中的回忆。图片和语音只回留言。' : '云模型还没连接。值班时小灯会先送出你的留言。'}</p>
    {me.active && <button className="primary" disabled={busy} onClick={() => change({ mode: 'off' })}>关闭值班</button>}</>}
    <label>我的值班留言<textarea value={note} maxLength={200} rows={2} placeholder="小灯亮着，留言已收到。等本人回来再聊吧。" onChange={e => {setEditingNote(true);setNote(e.target.value);}} /></label>
    {state.cloud && <small>模型未能回复时使用这句话。</small>}
    <button className={me.active && !paused ? 'option' : 'primary'} disabled={busy || paused}
      onClick={() => change({ mode: 'always', note: note.trim() })}>{me.active && !paused ? '保存值班留言' : '手动开启值班'}</button>
    <small>小灯只回复亮灯后的新消息。选「只给TA留言」的消息不会交给小灯。</small>
    <div className="lamp-profile">
      <h3>像我一样说话</h3>
      {unavailable && <div role="status">
        <p>暂时无法核实当前设置，请联网后重新读取。</p>
        <button className="option" disabled={busy} onClick={reload}>重新读取值班状态</button>
      </div>}
      {!unavailable && stale && <div role="status">
        <p>设置已更新，下方显示最新选择。请重新确认语气学习。</p>
        <button className="option" disabled={busy} onClick={()=>setDraft(undefined)}>使用最新设置</button>
        {draft.nickname.trim() !== profile.nickname &&
          <button className="option" disabled={busy}
            onClick={()=>setDraft({...profile,nickname:draft.nickname})}>
            仅带回草稿称呼「{draft.nickname.trim() || '空'}」
          </button>}
      </div>}
      <label>我平时叫 TA<input value={nickname} maxLength={20} placeholder="写个专属昵称" disabled={busy || stale}
        onChange={e=>setDraft({...active,nickname:e.target.value})} /></label>
      <label><input type="checkbox" checked={learning} disabled={busy || stale}
        onChange={e=>setDraft({...active,learning:e.target.checked})} /> 从我今后的文字学习语气</label>
      <small>{state.count ? '已观察 '+state.count+' 条，'+state.style : '只统计句长、常用称呼、语气词和表情。跳过只给本人看的留言，不上传整段聊天。'}</small>
      {!learning && state.profile.learning && <small>保存后会清除我的语气统计，聊天记录保留。</small>}
      {!stale && !unavailable && <small role="status">
        {result==='uncertain' ? '未收到保存确认。' : result==='saved' && !draft ? '已保存。' : ''}
        服务器上次确认的语气学习状态为{profile.learning?'开启':'关闭'}。
      </small>}
      <button className="option" disabled={busy || stale || unavailable} onClick={()=>save({...active,nickname:nickname.trim()})}>保存称呼和语气</button>
    </div>
  </div>;
}
