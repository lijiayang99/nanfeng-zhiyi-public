import { useState } from 'react';
import type { Room } from '../../../packages/contracts/chat.ts';
import { Avatar, Icon, Logo } from '../art.tsx';
import { pages, type Page } from './pages.ts';

type Links={open(p:Page):void};
function Links({list,open}:Links & {list:Page[]}) {
  return <nav>{list.map(key=><button key={key} onClick={()=>open(key)}>
    <Icon name={pages[key].icon} size={21}/>{pages[key].title}<Icon name="right" size={15}/>
  </button>)}</nav>;
}
export function Rail({open,settings}:Links & {settings():void}) {
  return <>
    <h2 className="brand"><Logo/>南风知意</h2>
    <button className="postcard" onClick={()=>open('us')}><div className="scenery"/><div className="pair">
      <Avatar id="a" size={44}/><Icon name="heart" solid size={17}/><Avatar id="b" size={44}/>
    </div><div className="caption">我们</div></button>
    <Links list={['images','moments','search','favorites']} open={open}/>
    <button className="rail-settings" onClick={settings}><Icon name="more"/>更多与设置</button>
  </>;
}
export function RoomMenu({room,open,logout,busy,unsent,resume}:Links & {
  room:Room; logout():void; busy:boolean; unsent:boolean; resume():void;
}) {
  const [confirming, setConfirming] = useState(false);
  if (confirming) return <div className="leave-chat" data-keep-open={true}>
    <h3>还有草稿或未确认的消息</h3>
    <p role="status">退出会清空本页草稿和待发队列。已经送达的消息会保留。</p>
    <button className="primary" autoFocus disabled={busy} onClick={resume}>继续聊天</button>
    <button className="option" disabled={busy} onClick={logout}>仍要退出</button>
  </div>;
  return <>
    <div className="menu-profile"><Avatar id={room.me.id} size={44}/><b>{room.me.name}</b></div>
    <Links list={['search','favorites','ideas']} open={open}/>
    <hr/>
    <Links list={['style','duty','devices']} open={open}/>
    <p className="hint">在登录管理中调整通知、密码和登录设备。</p>
    <footer><button disabled={busy} onClick={()=>unsent ? setConfirming(true) : logout()} aria-label="退出"><Icon name="logout" size={17}/>退出</button></footer>
  </>;
}
