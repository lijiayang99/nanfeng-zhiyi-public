import { useOverlayBack } from '../navigation/overlayBack.ts';
import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { ComposerIcon as Icon } from './ComposerIcon.tsx';
import type { MediaDraft } from './draft.ts';

type DraftPhotoViewerProps = {
  drafts: MediaDraft[];
  index: number;
  opener: HTMLButtonElement;
  onBrowse(photo: MediaDraft): void;
  onMove(photo: MediaDraft, direction: -1 | 1): void;
  onClose(): void;
};

export function DraftPhotoViewer({ drafts, index, opener, onBrowse, onMove, onClose }: DraftPhotoViewerProps) {
  useOverlayBack(true,onClose);
  const dialog = useRef<HTMLDialogElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const first = index === 0;
  const last = index === drafts.length - 1;

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (!modal) return;
    modal.showModal();
    return () => {
      modal.close();
      if (opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  useLayoutEffect(() => {
    const area = stage.current;
    if (!area) return;
    area.scrollLeft = zoomed ? (area.scrollWidth - area.clientWidth) / 2 : 0;
    area.scrollTop = zoomed ? (area.scrollHeight - area.clientHeight) / 2 : 0;
  }, [zoomed]);

  function browse(direction: -1 | 1) {
    const photo = drafts[index + direction];
    if (!photo) return;
    setZoomed(false);
    onBrowse(photo);
  }

  function startSwipe(event: PointerEvent<HTMLDivElement>) {
    if (zoomed || !event.isPrimary || event.button !== 0) return;
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function finishSwipe(event: PointerEvent<HTMLDivElement>) {
    const start = swipe.current;
    if (start?.id !== event.pointerId) return;
    swipe.current = null;
    const distance = event.clientX - start.x;
    if (Math.abs(distance) >= 44 && Math.abs(distance) > Math.abs(event.clientY - start.y) * 1.25) {
      browse(distance < 0 ? 1 : -1);
    }
  }

  function resetSwipe(event: PointerEvent<HTMLDivElement>) {
    if (swipe.current?.id === event.pointerId) swipe.current = null;
  }

  return <dialog ref={dialog} className="draft-photo-viewer" aria-label="待发送照片"
    onCancel={event => {
      event.preventDefault();
      onClose();
    }}
    onKeyDown={event => {
      if (event.key === 'Escape') event.stopPropagation();
      if (zoomed || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      event.preventDefault();
      browse(event.key === 'ArrowLeft' ? -1 : 1);
    }}>
    <div className="draft-photo-header">
      <button type="button" aria-label="关闭照片预览" autoFocus onClick={onClose}><Icon name="close" /></button>
      <span role="status">{index + 1} / {drafts.length}</span>
      <button type="button" onClick={() => setZoomed(!zoomed)}>{zoomed ? '还原图片' : '放大图片'}</button>
    </div>
    <div ref={stage} className="draft-photo-stage" data-zoomed={zoomed} tabIndex={zoomed ? 0 : undefined}
      onPointerDown={startSwipe} onPointerUp={finishSwipe}
      onPointerCancel={resetSwipe} onLostPointerCapture={resetSwipe}>
      <img src={drafts[index].url} alt="待发送图片大图" draggable={false} />
    </div>
    {drafts.length > 1 && <div className="draft-photo-controls">
      <div className="draft-photo-navigation" role="group" aria-label="切换照片">
        <button type="button" aria-disabled={first} onClick={() => browse(-1)}>上一张</button>
        <button type="button" aria-disabled={last} onClick={() => browse(1)}>下一张</button>
      </div>
      <div className="draft-photo-order" role="group" aria-label="发送顺序">
        <button type="button" aria-disabled={first} onClick={() => onMove(drafts[index], -1)}>前移一位</button>
        <button type="button" aria-disabled={last} onClick={() => onMove(drafts[index], 1)}>后移一位</button>
      </div>
    </div>}
  </dialog>;
}
