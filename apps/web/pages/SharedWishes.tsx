import { WishVoyage } from './WishVoyage.tsx';
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { localCalendarDate, MOMENT_TITLE_LIMIT } from '../../../packages/contracts/moments.ts';
import { WISH_LIMIT, WISH_NOTE_LIMIT, validWishText, wishDraft, type Wish, type WishChange, type WishReceipt } from '../../../packages/contracts/wishes.ts';
import { ApiError, request } from '../api.ts';
import './wishes.css';

export type WishSession = { items?: Wish[] };
export type SaveWish = (change: WishChange) => Promise<WishReceipt | string>;
type Draft = Pick<Wish, 'id' | 'revision' | 'kind' | 'title' | 'note'>;

function sameContent(a: Pick<Wish, 'kind' | 'title' | 'note'>, b: Pick<Wish, 'kind' | 'title' | 'note'>) {
  return a.kind === b.kind && a.title === b.title && a.note === b.note;
}

export function SharedWishes({ session, revision, memoryIds, body, guard, onExit, save, record, openMemory }: {
  session: WishSession; revision: number; memoryIds: ReadonlySet<string>;
  body: RefObject<HTMLDivElement | null>;
  guard: RefObject<((navigation: 'back' | 'tab') => boolean) | null>; onExit(): void;
  save: SaveWish; record(wish: Wish): void; openMemory(wish: Wish): void;
}) {
  const [items, setItems] = useState(session.items);
  const [draft, setDraft] = useState<Draft>();
  const [submitted, setSubmitted] = useState<Extract<WishChange, { action:'save' }>>();
  const [removing, setRemoving] = useState<Wish>();
  const [message, setMessage] = useState('');
  const [error, setError] = useState<'legacy' | 'unavailable'>();
  const [reload, setReload] = useState(0);
  const [pending, setPending] = useState(false);
  const writing = useRef(false);
  const life = useRef(false);
  const reads = useRef(0);
  const loading = useRef<AbortController>(null);
  const input = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const originScroll = useRef<number>(null);
  const [fresh, setFresh] = useState(false);
  const current = draft && items?.find(wish => wish.id === draft.id);
  const conflicted = current && current.revision !== draft?.revision ? current : undefined;
  const missing = fresh && !!draft?.revision && !current;
  const acknowledged = fresh && current && submitted && current.id === submitted.id &&
    current.revision === submitted.revision + 1 && sameContent(current, submitted);

  useEffect(() => {
    life.current = true;
    return () => { life.current = false; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    loading.current = controller;
    reads.current++;
    const { signal } = controller;
    setFresh(false);
    void request<Wish[]>('room/wishes', { signal }).then(next => {
      if (signal.aborted) return;
      session.items = next;
      setItems(next);
      setFresh(true);
      setError(undefined);
    }).catch(reason => {
      if (signal.aborted) return;
      if (reason instanceof ApiError && reason.status === 401) onExit();
      else if (reason instanceof ApiError && reason.status === 404) {
        session.items = undefined;
        setItems(undefined);
        setError('legacy');
      } else setError('unavailable');
    });
    return () => controller.abort();
  }, [session, revision, reload, onExit]);

  function dismissDraft() {
    setDraft(undefined);
    setSubmitted(undefined);
    setMessage('');
  }

  useEffect(() => {
    if (!acknowledged || pending || !draft || !submitted) return;
    const clean = wishDraft(draft.kind, draft.title, draft.note);
    if (!clean || !sameContent(clean, submitted)) return;
    dismissDraft();
    setMessage('已核对，心愿已保存。');
  }, [acknowledged, pending, draft, submitted]);
  useEffect(() => {
    if (fresh && removing && items?.find(wish => wish.id === removing.id)?.revision !== removing.revision) {
      setRemoving(undefined);
      setMessage('心愿已在另一台设备修改，请重新确认是否移除。');
    }
  }, [fresh, removing, items]);

  useLayoutEffect(() => {
    guard.current = destination => {
      if (writing.current) return true;
      if (removing) { setRemoving(undefined); return destination === 'back'; }
      if (!draft) return false;
      if (!confirm('放弃这次未保存的心愿？')) return true;
      dismissDraft();
      return destination === 'back';
    };
    return () => { guard.current = null; };
  }, [draft, removing, guard]);
  const draftId = draft?.id;
  useLayoutEffect(() => {
    if (draftId) {
      editor.current?.scrollIntoView({ block:'nearest' });
      input.current?.focus({ preventScroll:true });
    } else if (originScroll.current !== null && body.current) {
      body.current.scrollTop = originScroll.current;
      originScroll.current = null;
      origin.current?.focus({ preventScroll:true });
    }
  }, [draftId, body]);

  async function write(change: WishChange, done?: () => void) {
    if (!fresh || writing.current) return;
    writing.current = true;
    setPending(true);
    setMessage('');
    const started = reads.current;
    try {
      const result = await save(change);
      if (!life.current) return;
      if (typeof result === 'string') setMessage(result);
      else {
        if (started === reads.current) {
          loading.current?.abort();
          const current = session.items ?? [];
          const at = current.findIndex(wish => wish.id === change.id);
          const updated = result.wish;
          const next = updated ? at < 0 ? [updated, ...current] : current.map(wish => wish.id === updated.id ? updated : wish) :
            current.filter(wish => wish.id !== change.id);
          session.items = next;
          setItems(next);
        }
        done?.();
      }
    } finally {
      writing.current = false;
      if (life.current) { setPending(false); setReload(number => number + 1); }
    }
  }

  function edit(button: HTMLButtonElement, wish?: Wish) {
    origin.current = button;
    originScroll.current = body.current?.scrollTop ?? 0;
    setMessage('');
    setRemoving(undefined);
    setDraft(wish ?? { id: crypto.randomUUID(), revision: 0, kind: 'go', title: '', note: '' });
  }

  const clean = draft && wishDraft(draft.kind, draft.title, draft.note);
  const titleCount = draft?.title.trim().length ?? 0;
  const noteCount = draft?.note.trim().length ?? 0;
  const incompleteTitle = !!draft && !validWishText(draft.title);
  const incompleteNote = !!draft && !validWishText(draft.note);
  const disabled = !fresh || pending;
  return <section className="shared-wishes" aria-label="共同心愿列表" data-keep-open={pending || !!draft || !!removing}>
    <header className="moments-toolbar wish-horizon">
      <WishVoyage/>
      <h3>一起想去，想做</h3>
      {!!items?.length && <p className="wish-tally">共 {items.length} 个 · 已完成 {items.filter(item => item.completedOn).length} 个</p>}
      <button className="option" type="button" disabled={disabled || !!draft || (items?.length ?? 0) >= WISH_LIMIT}
        onClick={event => edit(event.currentTarget)}>记下心愿</button>
    </header>
    {error === 'legacy' && <p role="status">此服务版本暂未提供共同心愿。</p>}
    {error === 'unavailable' && <div role="status"><p>暂时无法读取共同心愿，草稿仍在本页。</p>
      <button className="option" type="button" onClick={() => setReload(value => value + 1)}>重新读取</button>
    </div>}
    {message && <p role="status">{message}</p>}
    {(items?.length ?? 0) >= WISH_LIMIT && <p className="moments-limit">共同心愿已写满 {WISH_LIMIT} 条。</p>}
    {draft && <form className="moments-editor wish-editor" ref={editor} onSubmit={event => {
      event.preventDefault();
      if (clean && !disabled && !writing.current && !conflicted && !missing) {
        const change = { action: 'save', id: draft.id, revision: draft.revision, ...clean } as const;
        setSubmitted(change);
        void write(change, dismissDraft);
      }
    }}>
      <h4>{draft.revision ? '编辑心愿' : '新的心愿'}</h4>
      <fieldset disabled={pending}>
        <label>想去还是想做
          <select value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value === 'do' ? 'do' : 'go' })}>
            <option value="go">想去</option><option value="do">想做</option>
          </select>
        </label>
        <label>心愿标题<input ref={input} required aria-invalid={titleCount > MOMENT_TITLE_LIMIT || incompleteTitle} aria-describedby="wish-title-count"
          value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <small id="wish-title-count">{titleCount} / {MOMENT_TITLE_LIMIT}{titleCount > MOMENT_TITLE_LIMIT && ' · 超出上限'}{incompleteTitle && ' · 有不完整的字符'}</small>
        <label>备注（选填）<textarea rows={3} aria-invalid={noteCount > WISH_NOTE_LIMIT || incompleteNote} aria-describedby="wish-note-count"
          value={draft.note} onChange={event => setDraft({ ...draft, note: event.target.value })} /></label>
        <small id="wish-note-count">{noteCount} / {WISH_NOTE_LIMIT}{noteCount > WISH_NOTE_LIMIT && ' · 超出上限'}{incompleteNote && ' · 有不完整的字符'}</small>
      </fieldset>
      {conflicted && <div className="wish-conflict" role="status">
        <p>{acknowledged ? '上次提交已保存，本页还有后续编辑。' : '另一台设备已修改这条心愿。'} 当前保存的是「{conflicted.title}」。{conflicted.note && `备注：${conflicted.note}`}</p>
        <button className="option" type="button" onClick={() => {
          setSubmitted(undefined);
          setDraft({ ...draft, revision: conflicted.revision });
        }}>保留草稿，按最新版本继续</button>
      </div>}
      {missing && <p role="status">这条心愿已移除。可复制本页文字后返回。</p>}
      <div className="moments-edit-actions">
        <button type="button" className="option" disabled={pending} onClick={() => guard.current?.('back')}>取消</button>
        <button type="submit" className="primary" disabled={disabled || !clean || !!conflicted || missing}>保存心愿</button>
      </div>
    </form>}
    {items?.length === 0 && !draft && !error && <p className="moments-empty">去一个没到过的地方，或一起做一件小事。</p>}
    {Object.entries({ '等我们去做': items?.filter(wish => !wish.completedOn), '已经一起完成': items?.filter(wish => wish.completedOn) })
      .map(([label, wishes]) => !!wishes?.length && <section key={label} className="wish-group">
        <h4>{label}</h4>
        {wishes.map(wish => <article key={wish.id} className="moments-card" aria-label={wish.title}>
          <div className="moments-card-title"><h5>{wish.title}</h5><span>{wish.kind === 'go' ? '想去' : '想做'}</span></div>
          {wish.note && <p className="moments-body">{wish.note}</p>}
          {wish.completedOn && <p className="moments-date">完成于 <time dateTime={wish.completedOn}>{wish.completedOn}</time></p>}
          {removing?.id === wish.id ? <div className="moments-confirm" role="group" aria-label="确认移除心愿">
            <p>双方都会移除这条心愿，已写下的回忆仍保留。</p>
            <div className="moments-actions">
              <button type="button" disabled={pending} onClick={() => setRemoving(undefined)}>取消</button>
              <button type="button" className="moments-danger" disabled={disabled} onClick={() => void write({
                action: 'remove', id: removing.id, revision: removing.revision,
              }, () => setRemoving(undefined))}>确认移除</button>
            </div>
          </div> : <div className="moments-actions">
            {!wish.completedOn && <button type="button" disabled={disabled || !!draft} onClick={() => void write({
              action: 'complete', id: wish.id, revision: wish.revision, date: localCalendarDate(),
            })}>标记完成</button>}
            {wish.completedOn && !wish.memoryId && <>
              <button className="option" type="button" data-story-key={wish.id} disabled={disabled || !!draft} onClick={() => record(wish)}>写成共同回忆</button>
              <button type="button" disabled={disabled || !!draft} onClick={() => void write({ action:'reopen', id:wish.id, revision:wish.revision })}>改为未完成</button>
            </>}
            {wish.memoryId && (memoryIds.has(wish.memoryId) ? <button type="button" data-story-key={wish.id} disabled={!!draft || pending}
              onClick={() => openMemory(wish)}>查看共同回忆</button> : <span>已写过回忆</span>)}
            <button type="button" disabled={disabled || !!draft} onClick={event => edit(event.currentTarget, wish)}>编辑心愿</button>
            <button type="button" disabled={disabled || !!draft} onClick={() => setRemoving(wish)}>移除心愿</button>
          </div>}
        </article>)}
      </section>)}
  </section>;
}
