import { useEffect, useState } from 'react';
import type { MemoryDay, Moment } from '../../../packages/contracts/moments.ts';
import { request } from '../api.ts';

export function DayLinks({ item, locate, cache, recalls }: {
  item: Moment; locate(seq: number): void; cache:Map<string, MemoryDay>; recalls:number;
}) {
  const key = item.id + ':' + item.revision + ':' + recalls;
  const [result, setResult] = useState<MemoryDay | 'error' | 'busy' | undefined>(()=>cache.get(key));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!attempt) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setResult('busy');
    void request<MemoryDay>(`room/moments/${item.id}/day?revision=${item.revision}`, {signal})
      .then(data => { if (!signal.aborted) { cache.set(key,data); setResult(data); } })
      .catch(() => { if (!signal.aborted) setResult('error'); });
    return () => controller.abort();
  }, [attempt, item.id, item.revision, cache, key]);
  const day = typeof result === 'object' ? result : null;
  return <div className="memory-links" aria-live="polite">
    {day?.firstMessage ? <>
      <button onClick={() => locate(day.firstMessage!)}>那天的聊天</button>
      {day.firstPhoto && <button onClick={() => locate(day.firstPhoto!)}>那天的第一张照片</button>}
      <button onClick={() => setAttempt(n => n+1)}>刷新</button>
    </> : <button disabled={result === 'busy'} onClick={() => setAttempt(n => n+1)}>
      {result === 'busy' ? '正在翻找…' : result === 'error' ? '暂时找不到，重试' :
        day ? '这一天还没有聊天，再看看' : '回看这一天'}
    </button>}
    <small>北京时间</small>
  </div>;
}
