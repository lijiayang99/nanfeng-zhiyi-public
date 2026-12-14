export type Anniversary = { date: string | null; revision: number };

export function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(19|20|21)\d\d-\d\d-\d\d$/.test(value)) return false;
  const stamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === value;
}

// ISO dates represent calendar days, not instants. Use local calendar fields so
// daylight-saving transitions never add or subtract a day.
export function describeDay(date: string, now = new Date()) {
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const days = Math.round((today - Date.parse(date + 'T00:00:00Z')) / 86_400_000);
  return days < 0 ? '距离纪念日还有 ' + (-days) + ' 天' : '我们在一起的第 ' + (days + 1) + ' 天';
}
