import { validLook, type Look } from '../../../packages/contracts/chat.ts';

export function initialLook(key: string): Look {
  try {
    const x = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (validLook(x)) return x;
  } catch { /* preferences are optional */ }
  return { theme: 'peach', faces: { a: 0, b: 1 }, large: false };
}
