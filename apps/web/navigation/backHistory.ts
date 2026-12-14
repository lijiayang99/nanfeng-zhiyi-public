// Only opaque session and depth markers enter browser history. A temporary
// position at chat root lets Back dismiss a preview without leaving the app.
const ROOT_LAYER = -1;
type Stack = { depth(): number; intercept(): boolean; pop(depth: number): void };

export function createBackHistory(stack: Stack, browser: Window = window) {
  const token = crypto.randomUUID();
  const history = browser.history;
  const navigation = browser.navigation;
  // Some webviews expose only History. With Navigation, match the direction
  // and destination of a late programmatic move without eating a user gesture.
  // A slow host can delay multiple close actions past the recovery timer.
  // Keep a short, bounded history only for browsers that report the source.
  const overdue: {delta:number; until:number}[] = [];
  function remember(delta:number) {
    if (!navigation) return;
    if (overdue.length === 4) overdue.shift();
    overdue.push({delta,until:performance.now()+10000});
  }
  function consume(delta:number) {
    const now=performance.now();
    const index=overdue.findIndex(move=>move.delta===delta && now<move.until);
    if (index<0) return false;
    overdue.splice(index,1);
    return true;
  }
  let traversal: {key:string; user:boolean; delta:number} | undefined;
  function observe(event: NavigateEvent) {
    const entry = navigation.currentEntry;
    const dest = event.destination;
    if (event.navigationType === 'traverse' && entry && dest.sameDocument && dest.key) {
      traversal = {key:dest.key, user:event.userInitiated, delta:dest.index-entry.index};
    }
  }
  const layers = new Set<() => void>();
  let mounted = false;
  let settling: {to:number; delta:number} | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function record(depth: number, replace = false) {
    try {
      history[replace ? 'replaceState' : 'pushState']({nf:token,depth},'');
    } catch { /* Restricted webviews retain in-page controls. */ }
  }
  function anchor() {
    if (settling !== null || stack.depth() !== 0 || !layers.size) return;
    if (history.state?.nf !== token) record(0,true);
    if (history.state?.nf === token && history.state.depth === 0) record(ROOT_LAYER);
  }
  function recover(threw = false) {
    const reached = history.state?.depth === settling?.to;
    if (settling && !reached && !threw) remember(settling.delta);
    traversal = undefined;
    settling = null;
    if (!mounted || history.state?.nf !== token) return;
    // Some embedded browsers ignore traversal without throwing or emitting
    // popstate. Resume from the current in-memory route, never force an exit.
    if (reached && history.state.depth <= stack.depth()) {
      rebuild(history.state.depth);
    } else {
      record(0,true);
      rebuild(0);
    }
  }
  function move(from: number, to: number) {
    clearTimeout(timeout);
    const delta = from === ROOT_LAYER ? -1 : to-from;
    traversal = undefined;
    timeout = setTimeout(recover,1500);
    settling = {to,delta};
    try {
      if (from === ROOT_LAYER) history.back();
      else history.go(delta);
    } catch {
      clearTimeout(timeout);
      recover(true);
    }
  }
  function rebuild(from: number) {
    for (let depth=from+1; depth<=stack.depth(); depth++) record(depth);
    anchor();
  }
  function previous(event: PopStateEvent) {
    const state = event.state;
    if (!Number.isInteger(state?.depth) || typeof state.nf !== 'string') return;
    // A delayed popstate may describe an entry that is no longer current.
    if (history.state?.nf !== state.nf || history.state.depth !== state.depth) return;
    const observed = traversal?.key === navigation?.currentEntry?.key ? traversal : undefined;
    // Only an attributed script move can consume a pending script action.
    // Never trade an expired request for the user's first real Back.
    const expectedMove = state.depth === settling?.to && !observed?.user &&
      (!observed || observed.delta === settling?.delta);
    const late = !expectedMove && observed?.user === false && consume(observed.delta);
    if (settling && !expectedMove && observed) remember(settling.delta);
    traversal = undefined;
    clearTimeout(timeout);
    settling = null;
    if (state.nf !== token) {
      // A previous account's route cannot be restored in this session.
      record(0,true);
      rebuild(0);
      return;
    }
    const to = state.depth;
    const depth = stack.depth();
    if (to === ROOT_LAYER || to > depth) {
      // A forward gesture cannot restore old drafts, calls or discarded routes.
      move(to,depth);
      return;
    }
    if (to < 0) return;
    if (late || expectedMove) {
      // A newer preview or call may already be open when async Back finishes.
      rebuild(to);
      return;
    }
    // A nested page never gets a fresh Back at its own depth. A replayed
    // notification must not minimize a newer call. Root overlays use -1 → 0.
    if (depth > 0 && to === depth) return;
    const dismiss = [...layers].at(-1);
    if (dismiss) {
      if (depth) rebuild(to);
      dismiss();
    } else if (to < depth) {
      if (stack.intercept()) rebuild(to);
      else stack.pop(to);
    }
  }
  function registerOverlay(dismiss: () => void) {
    layers.add(dismiss);
    anchor();
    return () => {
      layers.delete(dismiss);
      // An incoming call may replace a photo viewer during the same commit.
      queueMicrotask(() => {
        if (mounted && !layers.size && settling === null && history.state?.nf === token &&
            history.state.depth === ROOT_LAYER) move(ROOT_LAYER,0);
      });
    };
  }
  function mount() {
    mounted = true;
    record(stack.depth(),true);
    anchor();
    navigation?.addEventListener?.('navigate',observe);
    browser.addEventListener('popstate',previous);
    return () => {
      mounted = false;
      overdue.length = 0;
      clearTimeout(timeout);
      navigation?.removeEventListener?.('navigate',observe);
      browser.removeEventListener('popstate',previous);
    };
  }
  function push() {
    if (settling === null) record(stack.depth());
  }
  function back(from: number, to: number) {
    if (settling !== null) return;
    if (history.state?.nf === token && history.state.depth === from) move(from,to);
    else record(to,true);
  }
  return {mount,registerOverlay,push,back};
}
