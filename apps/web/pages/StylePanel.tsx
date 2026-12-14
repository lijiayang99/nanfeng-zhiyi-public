import type { Look, Room } from '../../../packages/contracts/chat.ts';
import { Avatar, Icon } from '../art.tsx';
import type { PortraitPhotoUrls, SavePortraitPhoto } from '../room/portraitPhotos.ts';
import { PortraitPicker } from './PortraitPicker.tsx';
import WallpaperPanel, { type WallpaperPanelProps } from './WallpaperPanel.tsx';

export function StylePanel({ room, look, change, photos, savePhoto, wallpaper }: {
  room: Room; look: Look; change(x: Look): void; photos: PortraitPhotoUrls; savePhoto: SavePortraitPhoto; wallpaper:WallpaperPanelProps;
}) {
  return <>
    <h3>聊天配色</h3>
    <div className="swatches">{(['peach', 'leaf', 'night'] as const).map((theme, i) =>
      <button key={theme} aria-pressed={look.theme === theme} onClick={() => change({ ...look, theme })}>
        <i className={'swatch ' + theme}>{look.theme === theme && <Icon name="check" size={19} />}</i>{['落日晚霞', '雨后青梅', '月光小夜曲'][i]}
      </button>)}</div>
    <WallpaperPanel mode={wallpaper}/>
    {[room.me, room.peer].map(person => {
      const title = person.id === room.me.id ? '我' : person.name;
      const photo = photos[person.id];
      return <div key={person.id} className="portrait-photo-settings"><h3>{title}的头像</h3>
        {!photo && <div className="faces">{[0, 1, 2, 3].map(index => <button key={index} aria-label={['小橘猫', '小白猫', '小灰猫', '小兔子'][index]} aria-pressed={look.faces[person.id] === index}
          onClick={() => change({ ...look, faces: { ...look.faces, [person.id]: index } })}><Avatar id={person.id} size={52} index={index} /></button>)}</div>}
        <PortraitPicker role={person.id} title={title} photo={photo} save={savePhoto} />
      </div>;
    })}
    <button className="option" aria-pressed={look.large} onClick={() => change({ ...look, large: !look.large })}>大号聊天文字 {look.large ? '已开启' : '已关闭'}</button>
    <p className="hint">配色、头像和大号文字随你的账号保留。</p>
  </>;
}
