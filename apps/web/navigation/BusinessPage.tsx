import type {ReactNode,RefObject} from 'react';
import {Icon} from '../art.tsx';
import {pageTitle,type Page} from './pages.ts';
import './navigation.css';

export function BusinessPage({page,body,back,close,children}:{
  page:Page;body:RefObject<HTMLDivElement|null>;back():void;close():void;children:ReactNode
}){
  return <main className={'business-page page-'+page} aria-label={pageTitle(page)}>
    <header><button className="round" onClick={back} aria-label="返回"><Icon name="back"/></button>
      <h1>{pageTitle(page)}</h1>
      <button className="round" onClick={close} aria-label="关闭"><Icon name="close" size={19}/></button>
    </header>
    <div key={page} className="page-scroll" ref={body} tabIndex={-1}>
      <div className="page-content">{children}</div>
    </div>
  </main>;
}
