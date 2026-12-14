import { useEffectEvent, useLayoutEffect, type RefObject } from 'react';

// Some soft keyboards only deliver beforeinput. Use the native event so
// insertLineBreak can be cancelled before it changes the controlled value.
export function useSendKey(field: RefObject<HTMLTextAreaElement | null>, active: boolean, send: () => void) {
  const submit = useEffectEvent(send);
  useLayoutEffect(() => {
    const el = field.current;
    if (!active || !el) return;
    let composing = false;
    let lastImeEnter = -Infinity;
    let modifiedEnter = false;
    let submitted = false;
    function start() { composing = true; }
    function end() {
      composing = false;
      // WebKit may end composition before the Enter key that chose a word.
      lastImeEnter = performance.now();
    }
    function reset() { composing = modifiedEnter = false; }
    function release(e: KeyboardEvent) { if (e.key === 'Enter') modifiedEnter = false; }
    function confirm(e: KeyboardEvent | InputEvent) {
      if (e.defaultPrevented || !e.cancelable || composing || e.isComposing) return;
      e.preventDefault();
      if (submitted || performance.now() - lastImeEnter < 60 || !el?.value.trim()) return;
      submitted = true;
      submit();
      queueMicrotask(() => { submitted = false; });
    }
    function keydown(e: KeyboardEvent) {
      if (e.key !== 'Enter') return;
      modifiedEnter = e.shiftKey || e.altKey || e.ctrlKey || e.metaKey;
      if (e.isComposing || composing || e.keyCode === 229) {
        // A legacy IME Enter can be followed by an unmarked line break.
        lastImeEnter = performance.now();
        return;
      }
      if (modifiedEnter) return;
      if (e.repeat) { e.preventDefault(); return; }
      confirm(e);
    }
    function beforeinput(e: InputEvent) {
      if (!modifiedEnter && (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph')) confirm(e);
    }
    el.addEventListener('compositionstart', start);
    el.addEventListener('compositionend', end);
    el.addEventListener('keydown', keydown);
    el.addEventListener('keyup', release);
    el.addEventListener('beforeinput', beforeinput);
    el.addEventListener('blur', reset);
    return () => {
      el.removeEventListener('compositionstart', start);
      el.removeEventListener('compositionend', end);
      el.removeEventListener('keydown', keydown);
      el.removeEventListener('keyup', release);
      el.removeEventListener('beforeinput', beforeinput);
      el.removeEventListener('blur', reset);
    };
  }, [field, active]);
}
