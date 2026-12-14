import assert from 'node:assert/strict';
import test from 'node:test';
import { formatLunarDate } from '../apps/web/pages/lunarDate.ts';
import { describeDay } from '../packages/contracts/anniversary.ts';
import { momentCountdown, parseMoment } from '../packages/contracts/moments.ts';

const lunarModule = new URL('../apps/web/pages/lunarDate.ts', import.meta.url);

test('农历与香港天文台公历对照表一致，包括春节换年、除夕和闰月', () => {
  // https://www.hko.gov.hk/sc/gts/time/conversion.htm
  const samples = [
    ['2024-02-09', '癸卯年腊月三十'],
    ['2024-02-10', '甲辰年正月初一'],
    ['2025-01-28', '甲辰年腊月廿九'],
    ['2025-01-29', '乙巳年正月初一'],
    ['2023-02-20', '癸卯年二月初一'],
    ['2023-03-21', '癸卯年二月三十'],
    ['2023-03-22', '癸卯年闰二月初一'],
    ['2025-07-25', '乙巳年闰六月初一'],
  ];
  for (const [date, expected] of samples) assert.equal(formatLunarDate(date), expected, date);
});

test('兼容 ICU 数字月份、繁体闰月标志和只有干支的年份', t => {
  const parts = t.mock.method(Intl.DateTimeFormat.prototype, 'formatToParts', () => [
    { type: 'yearName', value: '癸卯' }, { type: 'month', value: '閏02月' }, { type: 'day', value: '01' },
  ]);
  assert.equal(formatLunarDate('2023-03-22'), '癸卯年闰二月初一');
  parts.mock.mockImplementation(() => [
    { type: 'relatedYear', value: '2023' }, { type: 'month', value: '12' }, { type: 'day', value: '29' },
  ]);
  assert.equal(formatLunarDate('2024-02-08'), '癸卯年腊月廿九');
});

test('日期缺失、非法或引擎不能提供农历时回退', async t => {
  for (const date of [null, undefined, '', '2026-02-29', '2026-2-01', '2200-01-01']) {
    assert.equal(formatLunarDate(date), undefined, String(date));
  }
  const options = Intl.DateTimeFormat.prototype.resolvedOptions;
  t.mock.method(Intl.DateTimeFormat.prototype, 'resolvedOptions', function (this: Intl.DateTimeFormat) {
    return { ...options.call(this), calendar: 'gregory' };
  });
  const fallback = await import(lunarModule.href + '?without-chinese-calendar');
  assert.equal(fallback.formatLunarDate('2024-02-10'), undefined);
});

test('同一公历日期在不同时区得到同一农历', () => {
  const previous = process.env.TZ;
  try {
    for (const zone of ['America/Los_Angeles', 'Asia/Shanghai', 'Pacific/Kiritimati']) {
      process.env.TZ = zone;
      assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, zone);
      assert.equal(formatLunarDate('2024-02-10'), '甲辰年正月初一', zone);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('农历仅作显示，保存日期和原公历闰日倒计时规则照常', () => {
  const date = '2024-02-29';
  assert.ok(formatLunarDate(date));
  assert.equal(parseMoment({ date, kind: 'day', title: '合成纪念日', body: '' })?.date, date);
  assert.deepEqual(momentCountdown(date, new Date(2025, 1, 27, 12)), { days: 1, nextDate: '2025-02-28' });
  assert.equal(describeDay(date, new Date(2024, 1, 29, 12)), '我们在一起的第 1 天');
});
