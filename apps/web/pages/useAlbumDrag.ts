import { useLayoutEffect, useRef, useState } from 'react';
import './album-drag.css';

const photoSelector = 'button.nf-lib-photo[data-order-id]:not(:disabled)';
const mouseThreshold = 5;
const touchThreshold = 8;
const holdTime = 360;

type Point = { x: number; y: number };
type DragEvents = WindowEventMap & DocumentEventMap;
type Gesture = {
  input: 'pointer' | 'touch';
  pointerId: number;
  start: Point;
  point: Point;
  source: HTMLButtonElement;
  scroll: HTMLElement;
  active: boolean;
  moved: boolean;
  target?: HTMLButtonElement;
  preview?: HTMLImageElement;
};

function photoAt(root: HTMLElement, target: EventTarget | null) {
  const photo = target instanceof Element ? target.closest<HTMLButtonElement>(photoSelector) : null;
  return photo && root.contains(photo) && photo.dataset.orderId ? photo : undefined;
}

function scrollContainer(photo: HTMLElement) {
  for (let node = photo.parentElement; node && node !== document.body; node = node.parentElement) {
    if (/auto|scroll|overlay/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight) return node;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function edgeSpeed(scroll: HTMLElement, { x, y }: Point) {
  const page = scroll === document.scrollingElement;
  const box = page ? { top: 0, bottom: innerHeight, left: 0, right: innerWidth } : scroll.getBoundingClientRect();
  const top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  const edge = Math.min(56, (bottom - top) / 4);
  if (edge <= 0 || x < box.left || x > box.right || y < top || y > bottom) return 0;
  const up = Math.max(0, 1 - (y - top) / edge);
  const down = Math.max(0, 1 - (bottom - y) / edge);
  return (down - up) * 18;
}

function point({ clientX, clientY }: { clientX: number; clientY: number }): Point {
  return { x: clientX, y: clientY };
}

export function useAlbumDrag({ enabled, version, onMove }: {
  enabled: boolean;
  version: string;
  onMove(id: string, targetId: string): void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const move = useRef(onMove);
  const blockClick = useRef<HTMLElement>(null);

  useLayoutEffect(() => { move.current = onMove; }, [onMove]);
  useLayoutEffect(() => {
    // React may replace the ordering effect before the release emits a click.
    const clear = () => { blockClick.current = null; };
    const click = (event: MouseEvent) => {
      if (event.detail === 0 || !(event.target instanceof Node) || !blockClick.current?.contains(event.target)) return;
      clear();
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('pointerdown', clear, true);
    window.addEventListener('touchstart', clear, true);
    window.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('pointerdown', clear, true);
      window.removeEventListener('touchstart', clear, true);
      window.removeEventListener('click', click, true);
    };
  }, []);

  useLayoutEffect(() => {
    const element = rootRef.current;
    if (!element || !enabled) return;
    const root = element;
    let gesture: Gesture | undefined;
    let hold: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    let lastFrame = 0;
    const cleanup: Array<() => void> = [];
    root.setAttribute('data-album-order-enabled', '');

    function listen<K extends keyof DragEvents>(target: EventTarget, type: K,
      handler: (event: DragEvents[K]) => void, options?: AddEventListenerOptions) {
      const listener = handler as EventListener;
      target.addEventListener(type, listener, options);
      // Older WebViews can ignore the AbortSignal listener option.
      cleanup.push(() => target.removeEventListener(type, listener, options?.capture));
    }

    function paint(current: Gesture) {
      const { x, y } = current.point;
      if (current.preview) current.preview.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
      const photo = photoAt(root, document.elementFromPoint(x, y));
      const target = photo !== current.source ? photo : undefined;
      if (target === current.target) return;
      current.target?.removeAttribute('data-album-drag-target');
      target?.setAttribute('data-album-drag-target', '');
      current.target = target;
    }

    function tick(time: number) {
      if (!gesture?.active) return;
      if (!root.contains(gesture.source)) { finish(); return; }
      const speed = gesture.moved ? edgeSpeed(gesture.scroll, gesture.point) : 0;
      if (speed) {
        gesture.scroll.scrollTop += speed * (lastFrame ? Math.min(32, time - lastFrame) / 16 : 1);
        paint(gesture);
      }
      lastFrame = time;
      frame = requestAnimationFrame(tick);
    }

    function start(current: Gesture) {
      if (gesture !== current || !root.contains(current.source)) return;
      current.active = true;
      current.source.setAttribute('data-album-drag-source', '');
      const image = current.source.querySelector('img');
      if (image) {
        const preview = document.createElement('img');
        preview.className = 'nf-album-drag-preview';
        preview.src = image.currentSrc || image.src;
        preview.alt = '';
        document.body.append(preview);
        current.preview = preview;
      }
      if (current.input === 'pointer') {
        try { current.source.setPointerCapture(current.pointerId); } catch { /* Window listeners still track it. */ }
      }
      setDragging(true);
      paint(current);
      lastFrame = 0;
      frame = requestAnimationFrame(tick);
    }

    function finish(drop?: Point) {
      const current = gesture;
      gesture = undefined;
      clearTimeout(hold);
      cancelAnimationFrame(frame);
      if (!current?.active) return;
      blockClick.current = root;
      current.source.removeAttribute('data-album-drag-source');
      current.target?.removeAttribute('data-album-drag-target');
      current.preview?.remove();
      if (current.input === 'pointer' && current.source.hasPointerCapture(current.pointerId)) {
        current.source.releasePointerCapture(current.pointerId);
      }
      setDragging(false);
      const id = current.source.dataset.orderId;
      const targetId = current.moved && drop && photoAt(root, document.elementFromPoint(drop.x, drop.y))?.dataset.orderId;
      if (id && targetId && id !== targetId && root.contains(current.source)) move.current(id, targetId);
    }

    function begin(source: HTMLButtonElement, startPoint: Point, input: Gesture['input'], pointerId: number) {
      const current: Gesture = { input, pointerId, start: startPoint, point: startPoint, source, scroll: scrollContainer(source), active: false, moved: input === 'pointer' };
      gesture = current;
      if (input === 'touch') hold = setTimeout(() => start(current), holdTime);
    }

    listen(root, 'pointerdown', event => {
      if (gesture || event.pointerType === 'touch' || event.button !== 0 || !event.isPrimary) return;
      const source = photoAt(root, event.target);
      if (source) begin(source, point(event), 'pointer', event.pointerId);
    });
    listen(window, 'pointermove', event => {
      const current = gesture;
      if (!current || current.input !== 'pointer' || event.pointerId !== current.pointerId) return;
      if (!(event.buttons & 1)) { finish(); return; }
      current.point = point(event);
      if (!current.active && Math.hypot(current.point.x - current.start.x, current.point.y - current.start.y) >= mouseThreshold) start(current);
      if (current.active) { event.preventDefault(); paint(current); }
    }, { passive: false });
    listen(window, 'pointerup', event => {
      if (gesture?.input === 'pointer' && event.pointerId === gesture.pointerId) finish(point(event));
    });
    const pointerCanceled = (event: PointerEvent) => {
      if (gesture?.input === 'pointer' && event.pointerId === gesture.pointerId) finish();
    };
    listen(window, 'pointercancel', pointerCanceled);
    listen(window, 'lostpointercapture', pointerCanceled, { capture: true });

    listen(window, 'touchstart', event => {
      if (event.touches.length !== 1) { finish(); return; }
      const source = photoAt(root, event.target);
      const touch = event.changedTouches[0];
      if (!gesture && source && touch) begin(source, point(touch), 'touch', touch.identifier);
    }, { passive: true });
    listen(window, 'touchmove', event => {
      const current = gesture;
      if (!current || current.input !== 'touch') return;
      const touch = Array.from(event.touches).find(item => item.identifier === current.pointerId);
      if (!touch || event.touches.length !== 1) { finish(); return; }
      current.point = point(touch);
      if (!current.active) {
        if (!event.cancelable || Math.hypot(current.point.x - current.start.x, current.point.y - current.start.y) >= touchThreshold) finish();
        return;
      }
      if (!event.cancelable) { finish(); return; }
      event.preventDefault();
      if (Math.hypot(current.point.x - current.start.x, current.point.y - current.start.y) >= touchThreshold)
        current.moved = true;
      paint(current);
    }, { passive: false, capture: true });
    listen(window, 'touchend', event => {
      if (gesture?.input !== 'touch') return;
      const touch = Array.from(event.changedTouches).find(item => item.identifier === gesture?.pointerId);
      if (!touch) return;
      if (gesture.active && event.cancelable) event.preventDefault();
      finish(point(touch));
    }, { passive: false, capture: true });
    listen(window, 'touchcancel', () => { if (gesture?.input === 'touch') finish(); });
    listen(window, 'scroll', () => {
      if (gesture?.input === 'touch' && !gesture.active) finish();
    }, { capture: true, passive: true });

    const blockNative = (event: Event) => { if (photoAt(root, event.target)) event.preventDefault(); };
    listen(root, 'dragstart', blockNative);
    listen(root, 'contextmenu', blockNative);
    listen(window, 'blur', () => finish());
    listen(window, 'pagehide', () => finish());
    listen(document, 'visibilitychange', () => { if (document.hidden) finish(); });
    listen(window, 'keydown', event => {
      if (event.key !== 'Escape' || !gesture) return;
      if (gesture.active) { event.preventDefault(); event.stopImmediatePropagation(); }
      finish();
    }, { capture: true });

    return () => {
      for (const dispose of cleanup) dispose();
      root.removeAttribute('data-album-order-enabled');
      finish();
    };
  }, [enabled, version]);

  return { rootRef, dragging };
}
