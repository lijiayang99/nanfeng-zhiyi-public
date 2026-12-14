import { formatLunarDate } from './lunarDate.ts';
import './anniversary-date.css';

export function LunarDate({ date, announce = false }: { date?: string | null; announce?: boolean }) {
  const text = formatLunarDate(date);
  if (!text && !announce) return null;
  return <span className="anniversary-lunar" aria-live={announce ? 'polite' : undefined} aria-atomic={announce || undefined}>
    {text && <>农历 {text}</>}
  </span>;
}

export function AnniversaryDates({ date }: { date: string }) {
  const [year, month, day] = date.split('-').map(Number);
  return <span className="anniversary-dates">
    <time dateTime={date}>{year}年{month}月{day}日</time>
    <LunarDate date={date} />
  </span>;
}
