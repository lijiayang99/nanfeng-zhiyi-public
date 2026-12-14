import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon } from '../art.tsx';
import { pageTitle, type SheetPage } from './pages.ts';

export function Sheet({ page, close, back, children, suspended, resumeCall }: { resumeCall?: () => void; suspended: boolean; page: SheetPage; close(): void; back?: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = pageTitle(page);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (suspended) dialog?.close();
    else if (!dialog?.open) dialog?.showModal();
  }, [suspended]);
  return <dialog className={'sheet ' + page} ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); close(); }} onClick={e => { if (e.target === ref.current) close(); }}>
    <div className="sheet-inner">
      {resumeCall && <button type="button" className="sheet-resume" onClick={resumeCall}>
        <Icon name="phone" size={16} /> 返回通话
      </button>}
      <header>{back && <button className="round" onClick={back} aria-label="返回"><Icon name="back" /></button>}
        <h2>{title}</h2><button className="round" onClick={close} aria-label="关闭"><Icon name="close" /></button></header>
      <section key={page}>{children}</section>
    </div>
  </dialog>;
}
