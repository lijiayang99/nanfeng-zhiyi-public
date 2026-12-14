import { useRef, useState } from 'react';
import { wishes, type Wish } from '../wishes/catalog.ts';
import { WishArt } from '../wishes/WishArt.tsx';
import './greeting.css';

export function Greeting({ send }: { send: (text: string) => void }) {
  const [chosen, choose] = useState<Wish>();
  const sent = useRef(false);
  return <div className="greetings">
    <div className="wish-preview" aria-live="polite" aria-atomic="true">
      <WishArt wish={chosen ?? wishes[0]} key={chosen?.kind ?? 'sample'} />
    </div>
    <div className="wish-options">
      {wishes.map(wish => <button key={wish.kind} type="button" aria-label={wish.name}
        aria-pressed={chosen === wish} onClick={()=>choose(wish)}>
        <WishArt wish={wish} still/>{wish.label}
      </button>)}
    </div>
    <p className="hint">{chosen ? '只送给 TA，小灯不会代答' : '选一份心意，先看看再送出'}</p>
    <button type="button" className="primary" disabled={!chosen} onClick={()=>{
      if (!chosen || sent.current) return;
      sent.current = true;
      send(chosen.text);
    }}>确认送出</button>
  </div>;
}
