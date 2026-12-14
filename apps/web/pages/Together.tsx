import {useEffect,useState} from 'react';
import type { Room } from '../../../packages/contracts/chat.ts';
import type { AlbumPage, AlbumPhoto } from '../../../packages/contracts/album.ts';
import type {Moment} from '../../../packages/contracts/moments.ts';
import {describeDay,type Anniversary} from '../../../packages/contracts/anniversary.ts';
import {Avatar,Icon} from '../art.tsx';
import {request} from '../api.ts';
import {albumImageUrl} from './LibraryAlbum.tsx';
import {AnniversaryDates} from './AnniversaryDate.tsx';
import {TodayTogether} from './TodayTogether.tsx';
import type {Page} from '../navigation/pages.ts';

export function Together({room,calendar,items,open,openWishes,openFeed,greet,albumRevision,todayRevision,onExit}:{
 room:Room;calendar?:Anniversary;items?:Moment[];open(p:Page):void;openWishes():void;openFeed():void;greet():void;albumRevision?:number;todayRevision:number;onExit():void
}) {
  const [photos,setPhotos]=useState<AlbumPhoto[]>([]);
  useEffect(()=>{
    const token=new AbortController();
    request<AlbumPage>('room/album?order=shared',{signal:token.signal})
      .then(r=>{if(!token.signal.aborted)setPhotos(r.photos.slice(0,4));})
      .catch(()=>{});
    return ()=>token.abort();
  },[albumRevision]);
  const story=items?.find(m=>m.kind==='memory');
  return <div className="together">
    <div className="us-art" role="img" aria-label="落日湖畔的两只猫"/>
    <div className="pair"><Avatar id={room.me.id} size={60}/><Icon name="heart" solid size={20}/><Avatar id={room.peer.id} size={60}/></div>
    <h2>{room.me.name} &amp; {room.peer.name}</h2>
    <button className="caption anniversary-caption" onClick={()=>open('anniversary')} aria-label="我们的纪念日"
      aria-describedby="together-anniversary-caption">
      <span id="together-anniversary-caption">
        {calendar?.date ? <>{describeDay(calendar.date)}<AnniversaryDates date={calendar.date} /></> : '记下我们的纪念日'}
      </span>
      <Icon name="right" size={13}/>
    </button>
    <button className="us-greet" onClick={greet}><Icon name="heart" size={17}/> 送一份心意</button>
    <TodayTogether peerName={room.peer.name} revision={todayRevision} onExit={onExit}/>
    <button className="us-link" aria-label="双人相册" onClick={()=>open('images')}>
      <strong><Icon name="album" size={20}/>双人相册<Icon name="right" size={16}/></strong>
      {photos.length?<span className="us-film">{photos.map(photo=><img key={photo.id} alt="" src={albumImageUrl(photo.id)}/>)}</span>:
        <small>一起拍下的风景，按月收藏。</small>}
    </button>
    <button className="us-link story" aria-label="两个人的时光簿" onClick={()=>open('moments')}>
      <strong><Icon name="book" size={20}/>两个人的时光簿<Icon name="right" size={16}/></strong>
      <small>{story?story.date+'　·　'+story.title:'纪念日和一起经历的故事'}</small>
    </button>
    <button className="us-link" onClick={openWishes} aria-label="共同心愿">
      <strong><Icon name="send" size={20}/>共同心愿<Icon name="right" size={16}/></strong>
      <small>一起想去的地方，想做的事</small>
    </button>
    <button className="us-link" aria-label="图文动态" onClick={openFeed}>
      <strong><Icon name="feed" size={20}/>图文动态<Icon name="right" size={16}/></strong>
      <small>翻看时光簿里的配图回忆</small>
    </button>
    <button className="us-link" aria-label="共同珍藏" onClick={()=>open('treasures')}>
      <strong><Icon name="star" size={20}/>共同珍藏<Icon name="right" size={16}/></strong>
      <small>两个人主动分享的聊天片段</small>
    </button>
    <button className="us-link" aria-label="双人信箱" onClick={()=>open('mail')}>
      <strong><Icon name="mail" size={20}/>双人信箱<Icon name="right" size={16}/></strong>
      <small>写信、定时投递和纪念日提醒</small>
    </button>
  </div>;
}
