import { createContext, useContext } from 'react';
import type { PortraitPhotoUrls } from './room/portraitPhotos.ts';
import './pages/portrait.css';
const paths = {
  flag: 'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0',
  mail: 'M5 4h14q3 0 3 3v10q0 3-3 3H5q-3 0-3-3V7q0-3 3-3ZM3 6l9 7 9-7',
  user: 'M20 21v-1a6 6 0 0 0-6-6h-4a6 6 0 0 0-6 6v1 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3 M7 10h10q3 0 3 3v5q0 3-3 3H7q-3 0-3-3v-5q0-3 3-3Z M12 14v3',
  eye: 'M2 12s3.2-7 10-7 10 7 10 7-3.2 7-10 7S2 12 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  hide: 'm3 3 18 18M10 5.2Q17 4 22 12q-1 2-3 4M6 7q-2 1-4 5 4 8 14 6 M9 10q-1 6 5 5',
  phone: 'M6 3H4q-2 0-1.5 3.5a19 19 0 0 0 15 15Q21 22 21 20v-3q0-1-1-1.5l-4-1.3-2.4 2a16 16 0 0 1-6-6L9.8 8 8 4q-.4-1-2-1Z',
  video: 'M6 5h8q3 0 3 3v8q0 3-3 3H6q-4 0-4-4V9q0-4 4-4ZM17 10l5-3v10l-5-3',
  more: 'M4 12h.1m7.9 0h.1m7.9 0h.1',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1Zm0 0v14',
  heart: 'M12 21S2 14.8 2 8.5C2 3 9 1.2 12 6c3-4.8 10-3 10 2.5C22 14.8 12 21 12 21Z',
  search: 'M17 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z M15.5 16 21 21',
  feed: 'M8 3h11q2 0 2 2v11q0 2-2 2H8q-2 0-2-2V5q0-2 2-2Z M3 7v11q0 3 3 3h11 M6 12l4-4 3 3 3-2 5 4 M10 15h6',
  album: 'M7 3h10q4 0 4 4v10q0 4-4 4H7q-4 0-4-4V7q0-4 4-4Z M3 17l5-5 4 4 4-5 5 5 M11 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
  star: 'm12 2 3.1 6.5 7 1-5.1 5 1.2 7-6.2-3.4-6.2 3.4 1.2-7-5.1-5 7-1Z',
  lamp: 'M10 3h4l5 11H5L10 3Zm2 11v7m-4 0h8m1-7v3',
  palette: 'M22 11a10 10 0 1 0-10 11c5 0-1-6 4-6q6 0 6-5ZM7 11h.7m1.6-4h.7m4 0h.7m2.3 4h.7',
  logout: 'M11 3H6q-3 0-3 3v12q0 3 3 3h5m-1-9h12m-5-5 5 5-5 5',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5',
  close: 'm6 6 12 12M18 6 6 18',
  right: 'm9 5 7 7-7 7',
  down: 'm5 9 7 7 7-7',
  back: 'm15 5-7 7 7 7',
  reply: 'M10 5 2 12l8 7v-4c5 0 9 0 12 4q-1-10-12-10Z',
  recall: 'M9 4 3 10l6 6M3 10h11a6 6 0 0 1 0 12h-2',
  copy: 'M11 8h7q3 0 3 3v7q0 3-3 3h-7q-3 0-3-3v-7q0-3 3-3ZM15 5q0-2-3-2H6q-3 0-3 3v7q0 2 2 2',
  check: 'm4 12 5 5L20 6',
  send: 'm2 10 20-7-7 19-4-8-9-4Zm9 4L22 3',
  play: 'M7 4v16l13-8Z',
  pause: 'M8 5v14m8-14v14',
};
export type SymbolName = keyof typeof paths;
export function Icon({ name, size = 22, solid = false }: { name: SymbolName; size?: number; solid?: boolean }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill={solid ? 'currentColor' : 'none'}
    stroke="currentColor" strokeWidth={name === 'more' ? 3.4 : 1.75} strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export const Portraits = createContext<{ faces: Record<string, number>; photos: PortraitPhotoUrls }>({ faces: {}, photos: {} });
export function Avatar({ id, size = 40, index }: { id: string; size?: number; index?: number }) {
  const { faces, photos } = useContext(Portraits);
  const photo = index === undefined ? photos[id] : undefined;
  if (photo) return <img aria-hidden="true" alt="" className="portrait portrait-photo" src={photo} width={size} height={size} />;
  const i = index ?? faces[id] ?? (id === 'a' ? 0 : 1);
  return <span aria-hidden="true" className={'portrait face' + i} style={{ width: size, height: size }} />;
}
export function Logo() {
  return <svg className="logo" aria-hidden="true" viewBox="0 0 76 40" fill="none">
    <path d="M1 30c14 9 28-1 22-8-5-6-12 2-2 8 11 6 19-2 24-8" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 4" strokeLinecap="round" />
    <path d="M31 13 73 2 56 34l-9-12-16-9Z" fill="currentColor" /><path d="M47 22 73 2 42 19l-1 11Z" fill="#ffcbac" /><path d="m41 30 6-8 3 4Z" fill="#be5043" />
  </svg>;
}
