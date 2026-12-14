import type { ReplyPolicy } from '../../../packages/contracts/chat.ts';
import { wishFor } from '../wishes/catalog.ts';
import { WishArt } from '../wishes/WishArt.tsx';
import { Avatar } from '../art.tsx';
import type { MediaDraft } from '../composer/draft.ts';

export type Outgoing = {
  clientMessageId: string;
  text: string | null;
  media: MediaDraft | null;
  failed: boolean;
  batchId?: string;
  blockedByReply?: boolean;
  waitingForEarlier?: boolean;
  manualOnly?: boolean;
  replyToSeq?: number;
  replyPolicy: ReplyPolicy;
  attachmentId?: string;
};

type Props = {
  me: string;
  items: Outgoing[];
  retry(item: Outgoing): void;
  cancel(item: Outgoing): void;
};

// Queue entries are appended as contiguous batches. A separate send, even
// another selection of the same pictures, must keep its own controls.
function groupPending(items: Outgoing[]) {
  const groups: Outgoing[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && item.batchId && last[0].batchId === item.batchId) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

export function PendingMessages({me, items, retry, cancel}: Props) {
  return groupPending(items).map(group => {
    const item = group[0];
    const multiple = group.length > 1;
    const wish = !item.replyToSeq && wishFor(item.text,item.replyPolicy);
    return <li className="line mine pending" key={item.clientMessageId}>
      <Avatar id={me} size={36} />
      <div className="unit">
        {wish ? <div className="bubble wish-bubble"><WishArt wish={wish} lazy/></div> :
          item.text && <p className="bubble text">{item.text}</p>}
        {multiple ? <div className="pending-grid">
          {group.map((entry,i) => <img key={entry.clientMessageId} loading="lazy" src={entry.media?.url}
            alt={i === 0 ? '待发送图片' : '排队中的照片'} />)}
        </div> : item.media?.kind === 'image' &&
          <img className="pending-image" loading="lazy" src={item.media.url} alt="待发送图片" />}
        {item.media?.kind === 'audio' && <audio controls src={item.media.url} aria-label="待发送语音" />}
      {item.waitingForEarlier ? <div><button type="button" onClick={() => cancel(item)}>取消</button></div> : item.blockedByReply ? <div className="pending-reply">
          <span role="status">引用已失效{item.replyPolicy === 'human-only' && ' · 只给TA留言'}</span>
          <div>
            <button onClick={() => retry(item)}>{multiple
              ? '去掉引用发送剩余 ' + group.length + ' 张' : '去掉引用发送'}</button>
            <button onClick={() => cancel(item)}>{multiple ? '取消首张' : '取消'}</button>
          </div>
        </div> : item.failed ? <div>
          <button onClick={() => retry(item)}>发送失败 · 重试</button>
          <button onClick={() => cancel(item)}>{multiple
            ? '取消首张，继续发送其余 ' + (group.length - 1) + ' 张' : '取消'}</button>
        </div> : <small>{item.media ? '等待服务器确认，请勿关闭' : '发送中…'}</small>}
      </div>
    </li>;
  });
}
