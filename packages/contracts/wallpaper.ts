export const wallpaperPresets = ['theme', 'mist', 'dusk'] as const;
export type WallpaperPreset = typeof wallpaperPresets[number];
export type Wallpaper = { kind: 'preset'; preset: WallpaperPreset } | { kind: 'photo'; id: string };
export type WallpaperScope = 'personal' | 'shared';
export type WallpaperSlot = { version: string | null; value: Wallpaper | null };
export type WallpaperRecord = Record<'a' | 'b' | 'shared', WallpaperSlot>;
export type WallpaperView = Record<WallpaperScope, WallpaperSlot> & { memberId: 'a' | 'b' };
export type WallpaperChange = WallpaperSlot & { scope: WallpaperScope; changeId: string };

export const wallpaperId = (id: unknown): id is string => typeof id === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

function validValue(value: unknown): value is Wallpaper | null {
  return value === null || (object(value) && Object.keys(value).length === 2 &&
    ((value.kind === 'preset' && wallpaperPresets.some(preset => preset === value.preset)) ||
      (value.kind === 'photo' && wallpaperId(value.id))));
}

function validSlot(value: unknown): value is WallpaperSlot {
  return object(value) && Object.keys(value).length === 2 && validValue(value.value) &&
    (wallpaperId(value.version) || (value.version === null && value.value === null));
}

export function validWallpaperRecord(value: unknown): value is WallpaperRecord {
  return object(value) && Object.keys(value).length === 3 && validSlot(value.a) && validSlot(value.b) && validSlot(value.shared);
}

export function validWallpaperView(value: unknown): value is WallpaperView {
  return object(value) && Object.keys(value).length === 3 && (value.memberId === 'a' || value.memberId === 'b') &&
    validSlot(value.personal) && validSlot(value.shared);
}

export function parseWallpaperChange(input: unknown): WallpaperChange | null {
  if (!object(input) || Object.keys(input).length !== 4) return null;
  const { scope, version, changeId, value } = input;
  if ((scope !== 'personal' && scope !== 'shared') || !(version === null || wallpaperId(version)) ||
      !wallpaperId(changeId) || changeId === version || !validValue(value)) return null;
  return { scope, version, changeId, value };
}

export function sameWallpaper(a: Wallpaper | null, b: Wallpaper | null) {
  if (!a || !b) return a === b;
  if (a.kind === 'preset') return b.kind === 'preset' && a.preset === b.preset;
  return b.kind === 'photo' && a.id === b.id;
}
