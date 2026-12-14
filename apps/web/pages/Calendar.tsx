import { useEffect, useState } from 'react';
import { describeDay, validDate, type Anniversary } from '../../../packages/contracts/anniversary.ts';
import { LunarDate } from './AnniversaryDate.tsx';

export function Calendar({ value, save, busy, reload }: {
  value?: Anniversary; save: (value: Anniversary) => void; busy: boolean; reload: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => { if (!draft) setDraft(value); }, [value, draft]);
  if (!draft || !value) return <button className="option" onClick={reload}>重新加载纪念日</button>;
  const changed = draft.revision !== value.revision;
  const date = draft.date;
  return <div className="calendar">
    <div className="scenery" />
    <h3>{validDate(date) ? describeDay(date) : '哪一天，对你们特别重要？'}</h3>
    <label>纪念日<input type="date" value={date ?? ''} min="1900-01-01" max="2199-12-31"
      onChange={e => { setConfirm(false); setDraft({ ...draft, date: e.target.value }); }} /></label>
    <LunarDate date={date} announce />
    <p className="hint">两个人都能看到和修改。当天算第 1 天，未来的日期会显示倒计时。</p>
    {changed ? <button className="option" onClick={() => { setConfirm(false); setDraft(value); }}>对方已更新，查看新日期</button> :
      <><button className="primary" disabled={busy || !validDate(date) || date === value.date} onClick={() => save(draft)}>保存纪念日</button>
        {value.date && <button className="revoke" disabled={busy} onClick={() => confirm ? save({ ...draft, date: null }) : setConfirm(true)}>
          {confirm ? '确认清除双方的纪念日' : '清除纪念日'}
        </button>}</>}
  </div>;
}
