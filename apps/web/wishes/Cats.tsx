import type { Wish } from './catalog.ts';

export function Paint({ id }: {id:string}) {
  return <defs>
    <radialGradient id={id+'ginger'} cx=".39" cy=".31" r=".73">
      <stop stopColor="#ffe1a3"/><stop offset=".62" stopColor="#ffba68"/><stop offset="1" stopColor="#ed8746"/>
    </radialGradient>
    <radialGradient id={id+'milk'} cx=".48" cy=".34" r=".73">
      <stop stopColor="#fffdf5"/><stop offset=".6" stopColor="#fff6e5"/><stop offset="1" stopColor="#f4ceb0"/>
    </radialGradient>
    <radialGradient id={id+'blush'}>
      <stop stopColor="#ff7777" stopOpacity=".87"/><stop offset=".64" stopColor="#ff9286" stopOpacity=".56"/><stop offset="1" stopColor="#ffab8e" stopOpacity="0"/>
    </radialGradient>
    <linearGradient id={id+'rose'} x2=".24" y2="1">
      <stop stopColor="#ff9891"/><stop offset=".5" stopColor="#fa626d"/><stop offset="1" stopColor="#dc3b56"/>
    </linearGradient>
    <linearGradient id={id+'paper'} x2=".12" y2="1">
      <stop stopColor="#fff5df"/><stop offset="1" stopColor="#ffbb91"/>
    </linearGradient>
  </defs>;
}

export function Heart({ id }: {id:string}) {
  return <g>
    <path d="M0 13C-3 10-18 2-14-8C-12-14-4-14 0-8C5-15 13-13 15-7C18 2 4 10 0 13Z"
      fill={'url(#'+id+'rose)'} stroke="#ca4c51" strokeWidth="1.1"/>
    <path d="M-10-5q.6-3.8 4-3.8" fill="none" stroke="#fff3dd" strokeWidth="2.6" strokeLinecap="round"/>
  </g>;
}

type Coat={id:string; ginger:boolean};
type Part=Coat & { kind:Wish['kind'] };
const fill=({id,ginger}:Coat)=>'url(#'+id+(ginger?'ginger':'milk')+')';

function Eyes({kind,ginger}:Part) {
  const open=kind==='letter'||(kind==='shy'&&!ginger);
  return <g className="love-blink" fill="#633127" stroke="none">
    {[-1,1].map(side=><g key={side} transform={'translate('+(side===1?29:-8)+' 5)'}>
      {open?<g>
        <ellipse rx={side===1?4.8:5.6} ry="7.4"/>
        <circle cx="-1.5" cy="-3" r="2.15" fill="white"/>
        <circle cx="1.4" cy="3" r="1.15" fill="#ffcb92"/>
      </g>:<path d={kind==='kiss'&&ginger?'M-5-3L4 1L-5 4':'M-7 3Q-.5-6 6 2'}
        stroke="#613128" fill="none" strokeWidth="3.6"/>}
    </g>)}
  </g>;
}

export function Head(props:Part) {
  const {id,kind,ginger}=props;
  const kiss=kind==='kiss'&&ginger;
  return <g className="love-head">
    <path d="M-44-13Q-47-31-41-49C-39-55-34-54-28-51L-10-40Q1-42 14-39L31-50Q38-54 41-46Q45-35 43-17Q51-3 49 10C48 30 30 39 1 40C-26 41-48 34-50 14Q-52 1-44-13Z"
      fill={fill(props)}/>
    <path d="M-39-20L-37-44Q-36-47-32-44L-20-36Q-32-30-39-20ZM24-35L34-44Q38-45 38-40L39-24Z"
      fill="#ff9487" stroke="none"/>
    {ginger&&<g stroke="none" fill="#dc6f35" opacity=".82">
      <path d="M-14-37Q-6-42-6-38Q-5-26-8-25Q-12-25-14-37ZM-2-39Q3-41 8-39Q8-23 4-22Q0-22-2-39ZM12-38L20-41Q18-30 15-29Q12-29 12-38Z"/>
      <path d="M-47-2Q-36-2-32 4Q-38 5-49 3ZM-49 9Q-37 9-34 13L-48 16ZM46-4L40 1L48 1Z"/>
      <path fill="#fff0d0" d="M-22 22Q-19 11-10 9Q-3 9 3 2Q10-6 16 3Q19 9 31 11Q41 14 40 24Q27 39 5 38Q-15 37-22 22Z"/>
    </g>}
    <path d="M-31-22q5-6 10-7" fill="none" stroke="white" opacity=".48" strokeWidth="3.6"/>
    <g className="love-glow" stroke="none">
      {[-21,37].map(x=><g key={x} transform={'translate('+x+' 15)'}>
        <ellipse fill={'url(#'+id+'blush)'} rx={x<0?19:12} ry="10"/>
        <path d="M-4 1l2-3m2 3 2-3m2 3 2-3" fill="none" stroke="#ed7169" strokeWidth="1.25"/>
      </g>)}
    </g>
    <Eyes {...props}/>
    <path d="M7 11Q11 9 14 11Q15 13 11 15Q6 13 7 11Z" fill="#b8544b" stroke="none"/>
    {kiss?<path d="M10 16q8-3 4 3q5 3-2 4" fill="#ff9b8e" strokeWidth="2.2"/>:
      <path d="M11 15q-3 7-8 2m8-2q2 7 8 2" fill="none" strokeWidth="2.25"/>}
    <path d="M-34 15l-17-3m18 8-16 4m91-10 12-3m-12 8 12 3" fill="none" stroke="#965345" strokeWidth="1.7"/>
  </g>;
}

export function Body(props:Coat) {
  const fur=fill(props);
  return <g>
    <g className="love-tail">
      <path d="M-23 76C-53 90-72 72-66 53Q-62 42-54 47C-45 52-58 62-46 64Q-40 66-31 57Z" fill={fur}/>
      {props.ginger&&<path d="M-66 55l13 3m-12 7 12-1m-6 11 10-7" stroke="#df7434" strokeWidth="4" fill="none"/>}
    </g>
    <path d="M-28 26Q-43 51-35 72Q-33 81-14 81H20Q36 80 35 60Q35 45 26 26Z" fill={fur}/>
    <ellipse cx="7" cy="58" rx="21" ry="20" fill="#fff8e9" stroke="none"/>
    <path d="M-27 32Q-6 47 25 32L24 41Q-5 56-25 41Z" fill={props.ginger?'#568e84':'#e76e67'} strokeWidth="1.6"/>
    <circle cx="6" cy="46" r="5" fill="#ffcc54" strokeWidth="1.45"/>
    <path d="M4 47h4m-2 0v3" fill="none" strokeWidth="1.3"/>
    <path d="M-26 77q-1-11 12-11q11 1 9 12q-2 6-15 4q-6 0-6-5ZM8 77Q8 66 19 66Q30 67 29 78Q27 83 15 82Q8 82 8 77Z" fill={fur}/>
    <path d="M-14 81v-4m4 3v-3m30 4v-4m4 3v-3" strokeWidth="1.3" opacity=".6"/>
  </g>;
}

export function Paw({id,ginger}:Coat) {
  return <g>
    <path d="M-7 7Q-14 0-9-9Q-4-16 5-12Q13-10 11-1L8 14Q6 19-2 17Z" fill={fill({id,ginger})}/>
    <path d="M-5-11l1 3m5-4 1 3" fill="none" strokeWidth="1.4" strokeOpacity=".65"/>
  </g>;
}
