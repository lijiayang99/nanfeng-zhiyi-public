import { createContext, useContext, useEffectEvent, useLayoutEffect } from 'react';

type Register = (dismiss: () => void) => () => void;
export const OverlayBack = createContext<Register | null>(null);

// A layer owns Back only for the time it is covering the current page.
export function useOverlayBack(active: boolean, dismiss: () => void) {
  const register = useContext(OverlayBack);
  const latest = useEffectEvent(dismiss);
  useLayoutEffect(() => {
    if (active && register) return register(() => latest());
  }, [active,register]);
}
