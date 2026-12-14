import type { SymbolName } from '../art.tsx';

export const pages = {
  history: {title:'聊天片段',icon:'search',surface:'page'},
  us: { title:'我们', icon:'heart', surface:'page' },
  search: { title: '搜索聊天记录', icon: 'search', surface:'page' },
  images: { title: '双人相册', icon: 'album', surface:'page' },
  mail: { title:'双人信箱', icon:'send', surface:'page' },
  photoSets: { title:'自定义相册', icon:'album', surface:'page' },
  ideas: { title:'我的改进建议', icon:'flag', surface:'page' },
  treasures: { title:'共同珍藏', icon:'heart', surface:'page' },
  favorites: { title: '我的收藏', icon: 'star', surface:'page' },
  anniversary: { title: '我们的纪念日', icon: 'heart', surface:'panel' },
  moments: { title: '两个人的时光簿', icon: 'book', surface:'page' },
  duty: { title: '小灯值班', icon: 'lamp', surface:'panel' },
  style: { title: '外观与头像', icon: 'palette', surface:'panel' },
  devices: { title: '登录管理', icon: 'lock', surface:'panel' },
} as const satisfies Record<string, { title:string; icon:SymbolName; surface:'page'|'panel' }>;

export type Page = keyof typeof pages;
export type SheetPage = Page | 'menu' | 'actions' | 'greet' | 'rewrite';
export const roomCompactQuery = '(max-width:859px), (pointer:coarse) and (max-height:540px)';
export function pageTitle(page: SheetPage) {
  if (page === 'menu') return '更多与设置';
  if (page === 'actions') return '消息操作';
  if (page === 'rewrite') return '重新编辑';
  if (page === 'greet') return '送一份心意';
  return pages[page].title;
}
export function fullPage(page: SheetPage | null): page is 'history'|'us'|'moments'|'search'|'images'|'favorites'|'ideas'|'treasures'|'mail'|'photoSets' {
  return !!page && page !== 'menu' && page !== 'actions' && page !== 'greet' && page !== 'rewrite' && pages[page].surface === 'page';
}
