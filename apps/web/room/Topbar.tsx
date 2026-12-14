import type { CallMedia, Room } from '../../../packages/contracts/chat.ts';
import type { DutyState } from '../../../packages/contracts/duty.ts';
import { Avatar, Icon } from '../art.tsx';
import type { Connection } from '../live.ts';
import { dutyPause } from './dutyPause.ts';

type TopbarProps = {
  peer: Room['peer'];
  status: Connection;
  online: boolean;
  duty?: DutyState;
  busy: boolean;
  canCall: boolean;
  openMenu(): void; openUs(): void;
  openDuty(): void;
  toggleDuty(): void;
  stopDuty(): void;
  startCall(media: CallMedia): void;
};

export function Topbar({ peer, status, online, duty, busy, canCall, openMenu, openUs, openDuty,
  toggleDuty, stopDuty, startCall }: TopbarProps) {
  const statusText = status === 'live' ? (online ? '已连接' : '对方不在线') : status === 'retrying' ? '正在重连' : '正在连接';
  const paused = dutyPause(duty)?.paused === true;
  const lampOn = !paused && (!!duty?.me.active || !!duty?.peer.active);
  const lampText = duty?.peer.active ? (duty.me.active ? '双方' : 'TA') : '我';
  return <>
    <header className="topbar">
      <button className="identity" onClick={openUs} aria-label="打开我们">
        <Avatar id={peer.id} size={44} />
        <span><h1>{peer.name}</h1><span className={'presence ' + (status === 'live' && online ? 'here' : '')} role="status">{statusText}</span></span>
      </button>
      <button className={'round lamp-switch' + (lampOn ? ' lit' : '')} disabled={!paused && (busy || status !== 'live')}
        aria-pressed={paused ? undefined : !!duty?.me.active} aria-label={paused ? '打开小灯值班' : duty?.me.active ? '关闭我的小灯' : '开启我的小灯'}
        title={paused ? '打开小灯值班' : duty?.me.active ? '轻点关灯' : '手动开启我的小灯'}
        onClick={paused ? openDuty : toggleDuty}>
        <Icon name="lamp" size={24} solid={lampOn} />
        {lampOn && <small>{lampText}</small>}
      </button>
      <button className="round" disabled={!canCall} aria-label="发起语音通话" onClick={() => startCall('audio')}><Icon name="phone" size={21} /></button>
      <button className="round" disabled={!canCall} aria-label="发起视频通话" onClick={() => startCall('video')}><Icon name="video" size={23} /></button>
      <button className="round" aria-label="更多" onClick={openMenu}><Icon name="more" /></button>
    </header>
    {duty && !paused && (lampOn || (!online && status === 'live')) && <div className="duty-bar">
      <button onClick={openDuty}>
        {duty.me.active && duty.peer.active ? '双方的小灯都在值班' : duty.me.active ? '我的小灯在值班' :
          duty.peer.active ? peer.name + '的小灯在值班' : peer.name + '离线，满 3 分钟自动亮灯'}
        <span> · {duty.cloud ? 'AI 陪伴' : '自动留言'}</span><Icon name="right" size={14} />
      </button>
      {duty.me.active && <button className="stop-lamp" disabled={busy || status !== 'live'}
        onClick={stopDuty}>关我的灯</button>}
    </div>}
  </>;
}
