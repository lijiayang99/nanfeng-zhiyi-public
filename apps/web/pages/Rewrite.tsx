import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { textIssue } from '../composer/textIssue.ts';

type Draft = { text: string; humanOnly: boolean };

export function Rewrite({ value, change, intercept, discard, submit }: {
  value: Draft;
  change(draft: Draft): void;
  intercept: RefObject<(() => boolean) | null>;
  discard(): void;
  submit(text: string): void;
}) {
  const [confirm, setConfirm] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const issue = textIssue(value.text);
  const dirty = !!value.text.trim();
  useLayoutEffect(() => {
    if (!dirty) return;
    intercept.current = () => { setConfirm(true); return true; };
    return () => { intercept.current = null; };
  }, [dirty, intercept]);

  return <form className="reedit" onSubmit={event=>{
    event.preventDefault();
    if (dirty && !confirm && !issue && field.current?.value === value.text.replace(/\r\n?/g, '\n')) submit(value.text.trim());
  }}>
    <p className="hint">原消息已撤回。{value.humanOnly ? '仍然只给真人留言。' : ''}</p>
    <textarea ref={field} aria-label="重新编辑消息" autoFocus rows={5}
      aria-invalid={issue ? true : undefined} aria-describedby={issue ? "rewrite-issue" : undefined}
      value={value.text} onChange={e=>{setConfirm(false);change({...value,text:e.target.value});}}/>
    {issue && <div id="rewrite-issue" className="text-issue" role="status">{issue}</div>}
    {confirm ? <div className="leave-chat">
      <p role="alert">这份改写还没有发出，放弃后无法找回。</p>
      <button type="button" className="primary" onClick={()=>{setConfirm(false);field.current?.focus();}}>继续编辑</button>
      <button type="button" className="option" onClick={discard}>放弃改写</button>
    </div> : <button type="submit" className="primary" disabled={!dirty || !!issue}>作为新消息发送</button>}
  </form>;
}
