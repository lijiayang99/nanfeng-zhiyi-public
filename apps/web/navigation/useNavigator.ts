import { useLayoutEffect, useRef, useState } from 'react';
import { createBackHistory } from './backHistory.ts';
import type { ContextTarget } from '../../../packages/contracts/context.ts';
import { fullPage, type SheetPage } from './pages.ts';

type Route = { seq?:number; context?:ContextTarget; page:SheetPage | null; scroll:number; focus?:HTMLElement; focusIndex?:number; library?:import("../pages/Library.tsx").LibrarySession; journal?:import("../moments.tsx").JournalSession };
// History contains an opaque session marker and a depth only. All selections stay in RAM.
export function useNavigator() {
  const stack = useRef<Route[]>([{page:null,scroll:0}]);
  const [current, show] = useState(stack.current[0]);
  const body = useRef<HTMLDivElement>(null);
  const intercept = useRef<null | (()=>boolean)>(null);
  const [navigation] = useState(()=>createBackHistory({
    depth:()=>stack.current.length-1,
    intercept:()=>intercept.current?.() ?? false,
    pop,
  }));
  useLayoutEffect(navigation.mount,[navigation]);
  function pop(to:number) {
    stack.current.length = to+1;
    const route=stack.current[to];
    // Search restores focus by result ID after its dates and results settle.
    const restoringSearch = !!route.library?.searchPosition;
    show(route);
    if (restoringSearch) return;
    requestAnimationFrame(()=>{
      if(stack.current.at(-1)!==route)return;
      // Do not steal focus if the user already tapped a field after returning.
      const active = document.activeElement;
      if (active && active!==document.body && active!==body.current) return;
      if(route.focus?.isConnected) route.focus.focus({preventScroll:true});
      else if(route.focusIndex!==undefined && route.focusIndex>=0)
        body.current?.querySelectorAll<HTMLElement>('button,input,textarea,select,a')[route.focusIndex]?.focus({preventScroll:true}); });
  }
  useLayoutEffect(()=>{
    const el=body.current;
    if(el) {el.scrollTop=current.scroll;el.focus({preventScroll:true});}
  },[current]);
  function go(page:SheetPage|null,seq?:number,context?:ContextTarget,journal?:Route['journal']) {
    const origin=stack.current.at(-1)!;
    if(origin.page===page && !context && !(page===null && origin.context))return;
    if (!page && origin.context && context) {
      const next = { ...origin, context };
      stack.current[stack.current.length-1] = next;
      show(next);
      return;
    }
    origin.scroll=body.current?.scrollTop??0;
    origin.focus=document.activeElement instanceof HTMLElement?document.activeElement:undefined;
    if(body.current && origin.focus) {
      const elements=[...body.current.querySelectorAll<HTMLElement>('button,input,textarea,select,a')];
      origin.focusIndex=elements.indexOf(origin.focus);
    }
    const next:Route={page,seq,context:context??(page&&!fullPage(page)?origin.context:undefined),journal,scroll:0};
    stack.current.push(next);
    navigation.push();show(next);
  }
  function back(home=false, force=false) {
    if (!force && intercept.current?.())return;
    const depth=stack.current.length-1;
    if(!depth)return;
    const target=home?0:depth-1;
    pop(target);
    navigation.back(depth,target);
  }
  function replace(page:SheetPage) {
    const route={page,scroll:0};
    stack.current[stack.current.length-1]=route;
    show(route);
  }
  return {current,body,registerOverlay:navigation.registerOverlay,go,goContext:(target:ContextTarget)=>go(null,undefined,target),
    goJournal:(kind: NonNullable<NonNullable<Route['journal']>['kind']>) => go('moments', undefined, undefined, {kind}),
    replace,intercept,back,hasParent:stack.current.length>2};
}
