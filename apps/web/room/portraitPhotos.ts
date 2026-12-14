import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { request } from '../api.ts';

type PortraitRole = 'a' | 'b';
type PortraitFiles = Partial<Record<PortraitRole, string>>;
export type PortraitPhotoUrls = Readonly<Partial<Record<string, string>>>;
export type SavePortraitPhoto = (role: string, cropped: Blob | null) => Promise<void>;

function usePhotoUrl(encoded: string | undefined) {
  const [url, setUrl] = useState<string>();
  useLayoutEffect(() => {
    if (!encoded) {
      setUrl(undefined);
      return;
    }
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const next = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [encoded]);
  return url;
}

export function usePortraitPhotos(owner: string) {
  const [files, setFiles] = useState<PortraitFiles>({});
  const lifetime = useRef<AbortController | null>(null);
  const readVersion = useRef(0);
  const guard = '?owner=' + encodeURIComponent(owner);

  const sync = useCallback(async () => {
    const scope = lifetime.current;
    if (!scope) return;
    const version = ++readVersion.current;
    try {
      const { photos } = await request<{ photos: PortraitFiles }>('me/portraits' + guard, { signal: scope.signal });
      if (!scope.signal.aborted && readVersion.current === version) setFiles(photos);
    } catch { /* Refresh again on reconnect or when an appearance event arrives. */ }
  }, [guard]);

  useEffect(() => {
    const scope = new AbortController();
    lifetime.current = scope;
    void sync();
    return () => {
      scope.abort();
      lifetime.current = null;
    };
  }, [sync]);

  const save: SavePortraitPhoto = async (role, cropped) => {
    const scope = lifetime.current;
    if (!scope || (role !== 'a' && role !== 'b')) throw new Error('Portrait session unavailable');
    const { photo } = await request<{ photo: string | null }>('me/portraits/' + role + guard, {
      method: cropped ? 'PUT' : 'DELETE', body: cropped, signal: scope.signal,
    });
    if (scope.signal.aborted) return;
    // A read started before this mutation may contain an older picture.
    ++readVersion.current;
    setFiles(current => ({ ...current, [role]: photo ?? undefined }));
    void sync();
  };

  const photos: PortraitPhotoUrls = { a: usePhotoUrl(files.a), b: usePhotoUrl(files.b) };
  return { photos, sync, save };
}
