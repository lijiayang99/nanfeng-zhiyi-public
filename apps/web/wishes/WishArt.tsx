import { memo, useEffect, useId, useRef, useState } from 'react';
import type { Wish } from './catalog.ts';
import { Body, Head, Heart, Paint, Paw } from './Cats.tsx';
import './motion.css';

function Bouquet({id}:{id:string}) {
  return <g transform="translate(153 105) rotate(12)">
    <g className="love-flower">
      <path d="M0 3Q-6 22 3 46" stroke="#548567" fill="none" strokeWidth="3.4"/>
      <path d="M-2 27Q-13 28-16 15Q-4 14-2 27ZM-1 33Q0 20 13 19Q11 32-1 33Z" stroke="#548567" strokeWidth="1.3" fill="#9fc78b"/>
      <path d="M0-9C-14-29-16-6-12-4C-34 1-16 13-9 10C-12 31 5 19 5 12C18 27 24 6 13 4C29-5 12-17 6-9C7-17 1-18 0-9Z"
        fill={'url(#'+id+'rose)'} stroke="#b9544e" strokeWidth="1.75"/>
      <circle r="7" fill="#ffdb76" stroke="#cb6947" strokeWidth="1.5"/>
      <circle cx="-2" cy="-2" r="2" fill="#fff4d5" stroke="none"/>
    </g>
  </g>;
}

function Envelope({id}:{id:string}) {
  return <g transform="translate(130 156)">
    <g className="love-mail">
      <path d="M-75-32H75V24Q75 30 69 30H-69Q-75 30-75 24Z" fill="#ffb692"/>
      <path d="M-74 25L-7-12Q0-16 7-12L74 25Q75 30 66 30H-67Q-75 30-74 25Z" fill={'url(#'+id+'paper)'}/>
      <path d="M-75-32H75L6 10Q0 14-6 10Z" fill="#fff7db"/>
      <path d="M-57-27L-3 5Q0 7 3 5L57-27" stroke="#df977b" strokeDasharray="3 5" strokeWidth="1.8" fill="none"/>
      <circle cy="5" r="17" fill="#ff8679" stroke="#bd5951"/>
      <g transform="translate(0 6) scale(.82)"><Heart id={id}/></g>
    </g>
  </g>;
}

function Cat({id,kind,ginger}:{id:string;kind:Wish['kind'];ginger:boolean}) {
  const part={id,kind,ginger};
  const hug=kind==='hug',shy=kind==='shy',letter=kind==='letter';
  const place=shy?(ginger?'translate(181 103) scale(-.81 .81)':'translate(97 99) scale(1.1)'):
    letter?(ginger?'translate(85 90) scale(.88)':'translate(174 90) scale(-.88 .88)'):
    ginger?'translate(79 100)':'translate(181 100) scale(-1 1)';
  return <g transform={place}>
    <g className={ginger?'love-orange':'love-white'}>
      <Body {...part}/>
      <Head {...part}/>
      {hug && <g transform="translate(-17 51)">
        <g className="love-arm">
          <path d="M0-4Q14-6 30-13Q52-19 54-5Q56 7 38 10Q10 20-2 10" fill={'url(#'+id+(ginger?'ginger':'milk')+')'}/>
          <path d="M52-9l-5 3m7 2-5 2" fill="none" strokeWidth="1.6"/>
        </g>
      </g>}
      {!hug&&!letter&&[-1,1].map(side=><g key={side} transform={'translate('+(side<0?-16:29)+' 48)'}>
        <g className={'love-paw '+(side<0?'outside':'inside')}><Paw {...part}/></g>
      </g>)}
    </g>
  </g>;
}

function Sprinkles({id,kind}:{id:string;kind:Wish['kind']}) {
  const center=kind==='shy'?120:130;
  return <>
    {[[29,42,1],[225,31,.78],[20,132,.63],[239,121,1],[66,182,.65],[210,174,.56]].map(([x,y,k],i)=>
      <g key={x} transform={'translate('+x+' '+y+') scale('+k+')'}>
        <path className={'love-star '+(i%2?'even':'odd')} fill="var(--wish-glint,#ffcd65)" stroke="#fffbdf" strokeWidth="1.25"
          d="M0-10Q1-1 8 0Q1 1 0 10Q-1 1-8 0Q-1-1 0-10Z"/>
      </g>)}
    {kind!=='letter'&&<g transform={'translate('+center+' 28)'}>
      <g className="love-main-heart"><Heart id={id}/></g>
    </g>}
    {[[center-35,29,.48,-23],[center+32,28,.61,15],[center+15,13,.34,32]].map(([x,y,k,r],i)=>
      <g key={i} transform={'translate('+x+' '+y+') rotate('+r+') scale('+k+')'}>
        <g className={'love-rise heart-'+i}><Heart id={id}/></g>
      </g>)}
  </>;
}

// Separate joints for the ears/head, paws and tails. The resting pose also
// serves as the thumbnail and the reduced-motion version.
function Scene({wish}:{wish:Wish}) {
  const id='pair'+useId().replace(/[^a-zA-Z0-9_-]/g,'');
  const {kind}=wish;
  const letter=kind==='letter';
  const backGinger=kind==='shy'||kind==='letter';
  return <svg aria-hidden="true" className={'love-scene scene-'+kind} viewBox="0 0 260 206" width="260" height="206">
    <Paint id={id}/>
    <ellipse cx="130" cy="180" rx="96" ry="10" fill="#963f43" opacity=".14"/>
    <g stroke="#843f31" strokeWidth="2.6" strokeLinejoin="round" strokeLinecap="round">
      {letter&&<path d="M55 125L121 81Q130 75 139 81L205 125Z" fill="#ff977d"/>}
      <Cat id={id} kind={kind} ginger={backGinger}/>
      <Cat id={id} kind={kind} ginger={!backGinger}/>
      {kind==='kiss'&&<g transform="translate(139 113) scale(.54) rotate(-12)">
        <g className="love-kiss"><Heart id={id}/></g>
      </g>}
      {kind==='shy'&&<Bouquet id={id}/>}
      {letter&&<>
        <Envelope id={id}/>
        <g transform="translate(81 127) scale(.86) rotate(172)"><Paw id={id} ginger/></g>
        <g transform="translate(179 127) scale(.86) rotate(188)"><Paw id={id} ginger={false}/></g>
        <g className="love-plane">
          <path fill="#ff8c74" strokeWidth="1.6" d="M-23-3L19-11L-6 12L-8 3Z"/>
          <path fill="#fff0cd" strokeWidth="1.6" d="M-8 3L19-11L2 18Z"/>
        </g>
      </>}
    </g>
    <Sprinkles id={id} kind={kind}/>
  </svg>;
}

export const WishArt=memo(function WishArt({wish,still=false,lazy=false}:{wish:Wish;still?:boolean;lazy?:boolean}) {
  const ref=useRef<HTMLSpanElement>(null);
  const [visible,setVisible]=useState(!lazy);
  useEffect(()=>{
    if (!lazy || !ref.current) return;
    if (typeof IntersectionObserver==='undefined') {setVisible(true);return;}
    const io=new IntersectionObserver(([entry])=>setVisible(entry.isIntersecting),{rootMargin:'48px'});
    io.observe(ref.current);
    return ()=>io.disconnect();
  },[lazy]);
  return <span ref={ref} data-wish={wish.kind} className={'love-art'+(still?' still':'')}
    role="img" aria-label={wish.alt}>
    {visible&&<Scene wish={wish}/>}
  </span>;
});
