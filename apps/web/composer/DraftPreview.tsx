import { useLayoutEffect, useState, type MouseEventHandler } from 'react';
import { ComposerIcon as Icon } from './ComposerIcon.tsx';
import { DraftPhotoViewer } from './DraftPhotoViewer.tsx';
import { PHOTO_LIMIT, type MediaDraft } from './draft.ts';

type DraftPreviewProps = {
  draft: MediaDraft;
  drafts: MediaDraft[];
  canReadImage: boolean;
  disabled: boolean;
  reading: boolean;
  inCall: boolean;
  add(): void;
  remove(item: MediaDraft): void;
  move(item: MediaDraft, direction: -1 | 1): void;
  paste: MouseEventHandler<HTMLButtonElement>;
  cancel(): void;
  send(): void;
};

export function DraftPreview({ draft, drafts, canReadImage, disabled, reading, inCall,
  add, remove, move, paste, cancel, send }: DraftPreviewProps) {
  const [preview, setPreview] = useState<{ photo: MediaDraft; opener: HTMLButtonElement } | null>(null);
  const index = preview ? drafts.indexOf(preview.photo) : -1;
  useLayoutEffect(() => {
    if (inCall || index < 0) setPreview(null);
  }, [inCall, index]);

  return <div className={'composer-preview' + (draft.kind === 'image' ? ' photo-preview' : '')}>
    {draft.kind === 'image' ? <>
      <div className="photo-strip">
        {drafts.map((item, i) => <div className="photo-tile" key={item.url}>
          <button type="button" className="photo-open" aria-label={'查看第' + (i + 1) + '张大图'}
            aria-disabled={inCall} aria-haspopup="dialog" onClick={event => {
              if (!inCall) setPreview({ photo: item, opener: event.currentTarget });
            }}>
            <img src={item.url} alt="" loading="lazy" decoding="async" />
            <span aria-hidden="true">{i + 1}</span>
          </button>
          <button type="button" className="photo-remove" aria-label={'移除第' + (i + 1) + '张'} onClick={() => remove(item)}>
            <Icon name="close" />
          </button>
        </div>)}
      </div>
      <div className="photo-count">已选 {drafts.length} 张
        {drafts.length < PHOTO_LIMIT && <>
          <button type="button" onClick={add}>继续添加</button>
          {canReadImage && <button type="button" onClick={paste} disabled={reading || disabled}
            aria-label="继续粘贴图片">{reading ? '读取中' : '粘贴'}</button>}
        </>}
      </div>
      {preview && index >= 0 && !inCall && <DraftPhotoViewer drafts={drafts} index={index}
        opener={preview.opener} onClose={() => setPreview(null)}
        onBrowse={photo => setPreview({ ...preview, photo })} onMove={move} />}
    </> : <audio controls src={draft.url} aria-label="待发送语音预览" />}
    <div className="composer-preview-actions">
      <button type="button" className="composer-icon composer-neutral" aria-label="取消" onClick={cancel}>
        <Icon name="close" />
      </button>
      <button type="button" className="composer-icon composer-primary" aria-label="发送" onClick={send}
        disabled={disabled} data-testid="send-media"><Icon name="send" /></button>
    </div>
  </div>;
}
