import { validDate } from '../../../packages/contracts/anniversary.ts';

const months = ['正', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '腊'];
const days = [
  '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十',
];
const stems = '甲乙丙丁戊己庚辛壬癸';
const branches = '子丑寅卯辰巳午未申酉戌亥';

const formatter = (() => {
  try {
    const value = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
      year: 'numeric', month: 'long', day: 'numeric', numberingSystem: 'latn', timeZone: 'Asia/Shanghai',
    });
    if (value.resolvedOptions().calendar === 'chinese' && typeof value.formatToParts === 'function') return value;
  } catch { /* Older engines may not support the Chinese calendar. */ }
})();

export function formatLunarDate(date: string | null | undefined): string | undefined {
  if (!formatter || !validDate(date)) return;
  // A stored date is a civil day. Format noon in UTC+08:00 regardless of the device zone.
  let parts: Intl.DateTimeFormatPart[];
  try { parts = formatter.formatToParts(Date.parse(date + 'T12:00:00+08:00')); }
  catch { return; }
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? '';
  const lunarDay = days[Number(part('day')) - 1];
  const match = /^(闰|閏)?(\d{1,2}|[一二三四五六七八九十正冬腊臘]|十一|十二)月?$/.exec(part('month'));
  if (!match || !lunarDay) return;
  const name = match[2];
  const month = /^\d+$/.test(name) ? months[Number(name) - 1] :
    ({ 一: '正', 冬: '十一', 十二: '腊', 臘: '腊' } as Record<string, string>)[name] ?? name;
  if (!month) return;

  const year = Number(part('relatedYear') || part('year'));
  const solarYear = Number(date.slice(0, 4));
  const cycle = year === solarYear || year === solarYear - 1
    ? stems[(year - 4) % stems.length] + branches[(year - 4) % branches.length]
    : part('yearName');
  if (!/^[甲乙丙丁戊己庚辛壬癸][子丑寅卯辰巳午未申酉戌亥]$/.test(cycle)) return;
  return cycle + '年' + (match[1] ? '闰' : '') + month + '月' + lunarDay;
}
