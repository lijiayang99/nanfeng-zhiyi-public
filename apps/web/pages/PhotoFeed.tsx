import type {Moment} from '../../../packages/contracts/moments.ts';
import {albumImageUrl} from './LibraryAlbum.tsx';
import './photoSets.css';

// Only existing, shared memory text and explicit album links belong here.
export function PhotoFeed({memories,open,view}:{
  memories:Moment[];open(id:string):void;view?(image:{src:string;storyId:string}):void;
}){
  const stories=memories.filter(item=>item.kind==='memory'&&item.albumPhotoIds?.length);
  return <div className="moments-list photo-feed">
    <p className="hint">这里是两个人已保存的配图回忆。写下回忆时从双人相册选图，保存后就能在这里看到。</p>
    {stories.map(item=><article key={item.id} className="moments-card">
      <time className="moments-date" dateTime={item.date}>{item.date}</time>
      <h3>{item.title}</h3>
      {item.shareAI&&<small className="moments-shared">小灯可参考回忆文字</small>}
      {item.body&&<p className="moments-body">{item.body}</p>}
      <div className="feed-grid">{item.albumPhotoIds!.map((id,index)=><button type="button" key={id}
        aria-label={'查看动态配图 '+(index+1)} onClick={()=>view?.({src:albumImageUrl(id),storyId:item.id})}>
        <img loading="lazy" decoding="async" src={albumImageUrl(id)} alt="回忆配图"/>
      </button>)}</div>
      <button type="button" className="option" data-story-key={item.id} onClick={()=>open(item.id)}>打开原回忆</button>
    </article>)}
    {!stories.length&&<p className="moments-empty">还没有从双人相册选图的回忆。</p>}
  </div>;
}
