import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Avatar } from '../art.tsx';
import type { SavePortraitPhoto } from '../room/portraitPhotos.ts';

const photoTypes = ['image/jpeg', 'image/png', 'image/webp'];
const defaultCrop = { zoom: 1, x: 0, y: 0 };
const encodedEdge = 384;
const clampPosition = (value: number) => Math.max(-1, Math.min(1, value));

function croppedPhoto(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('Could not prepare portrait'));
    }, 'image/png');
  });
}

export function PortraitPicker({ role, title, photo, save }: {
  role: string; title: string; photo?: string; save: SavePortraitPhoto;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLCanvasElement>(null);
  const [file, setFile] = useState<File>();
  const [image, setImage] = useState<HTMLImageElement>();
  const [crop, setCrop] = useState(defaultCrop);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const drag = useRef<{ pointer: number; x: number; y: number; start: typeof defaultCrop } | null>(null);

  function choose(next: File | undefined) {
    if (!next) return;
    if ((next.type && !photoTypes.includes(next.type)) || next.size > 25 * 1024 ** 2) {
      setError('请选择 25 MB 以内的 JPEG、PNG 或 WebP 照片。');
      return;
    }
    drag.current = null;
    setError('');
    setCrop(defaultCrop);
    setImage(undefined);
    setFile(next);
  }

  useEffect(() => {
    if (!file) return;
    const source = URL.createObjectURL(file);
    const next = new Image();
    next.onload = () => {
      const { naturalWidth: width, naturalHeight: height } = next;
      if (!width || !height || width * height > 40_000_000) {
        setError('照片尺寸过大，请选择较小的照片。');
        setFile(undefined);
        return;
      }
      setImage(next);
    };
    next.onerror = () => {
      setError('无法预览这张照片，请选择其他文件。');
      setFile(undefined);
    };
    next.src = source;
    return () => {
      next.onload = null;
      next.onerror = null;
      URL.revokeObjectURL(source);
    };
  }, [file]);

  const width = image?.naturalWidth ?? 0;
  const height = image?.naturalHeight ?? 0;
  const side = Math.min(width, height) / crop.zoom;
  const travelX = width - side;
  const travelY = height - side;
  useLayoutEffect(() => {
    const canvas = preview.current;
    const context = canvas?.getContext('2d');
    if (!image || !context) return;
    context.clearRect(0, 0, encodedEdge, encodedEdge);
    context.drawImage(image, travelX * (crop.x + 1) / 2, travelY * (crop.y + 1) / 2,
      side, side, 0, 0, encodedEdge, encodedEdge);
  }, [image, crop.x, crop.y, travelX, travelY, side]);

  function startDrag(event: PointerEvent<HTMLCanvasElement>) {
    if (saving || drag.current || event.button !== 0) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: crop };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent<HTMLCanvasElement>) {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const scale = 2 * side / event.currentTarget.getBoundingClientRect().width;
    setCrop(current => ({
      ...current,
      x: travelX ? clampPosition(start.start.x - (event.clientX - start.x) * scale / travelX) : 0,
      y: travelY ? clampPosition(start.start.y - (event.clientY - start.y) * scale / travelY) : 0,
    }));
  }

  function cancel() {
    drag.current = null;
    setFile(undefined);
    setImage(undefined);
    setError('');
  }

  async function persist(canvas: HTMLCanvasElement | null) {
    setError('');
    setSaving(true);
    try {
      await save(role, canvas ? await croppedPhoto(canvas) : null);
      cancel();
    } catch {
      setError(canvas ? '照片未保存，请稍后重试。' : '恢复失败，请稍后重试。');
    } finally { setSaving(false); }
  }

  return <div className="portrait-picker">
    <input ref={picker} hidden type="file" accept={photoTypes.join(',')} onChange={event => {
      choose(event.currentTarget.files?.[0]);
      event.currentTarget.value = '';
    }} />
    <div className="portrait-actions">
      {photo && <Avatar id={role} size={52} />}
      <button className="option" type="button" aria-label={'为' + title + '选择照片'} disabled={saving}
        onClick={() => picker.current?.click()}>{photo || file ? '更换照片' : '选择照片'}</button>
      {photo && !file && <button className="option" type="button" aria-label={'恢复' + title + '的预设头像'} disabled={saving}
        onClick={() => void persist(null)}>恢复预设头像</button>}
    </div>
    {file && !image && <div className="portrait-actions">
      <p className="hint" role="status">正在预览照片…</p>
      <button type="button" className="option" onClick={cancel}>取消</button>
    </div>}
    {image && <div className="portrait-crop">
      <canvas ref={preview} width={encodedEdge} height={encodedEdge} role="img" aria-label={title + '的圆形头像预览'}
        onPointerDown={startDrag} onPointerMove={moveDrag} onLostPointerCapture={() => { drag.current = null; }} />
      <p className="hint">拖动照片，或用下方滑块调整。</p>
      <label>缩放<input type="range" min={1} max={4} step={0.01} value={crop.zoom} disabled={saving}
        onChange={event => setCrop({ ...crop, zoom: event.currentTarget.valueAsNumber })} /></label>
      <label>左右位置<input type="range" min={-1} max={1} step={0.01} value={crop.x} disabled={saving || travelX === 0}
        onChange={event => setCrop({ ...crop, x: event.currentTarget.valueAsNumber })} /></label>
      <label>上下位置<input type="range" min={-1} max={1} step={0.01} value={crop.y} disabled={saving || travelY === 0}
        onChange={event => setCrop({ ...crop, y: event.currentTarget.valueAsNumber })} /></label>
      <div className="portrait-actions">
        <button type="button" className="option" disabled={saving} onClick={cancel}>取消</button>
        <button type="button" className="primary" disabled={saving} onClick={() => {
          if (preview.current) void persist(preview.current);
        }}>{saving ? '正在保存…' : '保存头像'}</button>
      </div>
    </div>}
    {error && <p className="hint" role="alert">{error}</p>}
  </div>;
}
