import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import sharp from 'sharp';
import { loadAssets } from '../../apps/server/main.ts';
import type { ArchiveEntry, ArchivePage } from '../../packages/contracts/archive.ts';
import type { Message } from '../../packages/contracts/chat.ts';
import { boot } from '../helpers.ts';
import { launch } from './browser.ts';

const stamp = (minutes: number) => Date.UTC(2025, 0, 13, 16, minutes);
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

function entry(id: number, minutes: number, text: string | null, extra: Partial<ArchiveEntry> = {}): ArchiveEntry {
  return { id: id.toString(16).padStart(64, '0'), at: stamp(minutes), ordinal: 1,
    speakerId: 'b', text, image: null, showTime: false, ...extra };
}

test('聊天时间线混排合成历史，分页游标、原位阅读及只读图片', { timeout: 60_000 }, async t => {
  const app = await boot({ assets: await loadAssets() });
  t.after(app.cleanup);
  const browser = await launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 700 }, timezoneId: 'Asia/Shanghai', hasTouch: true });
  page.setDefaultTimeout(7000);
  const cookie = await app.login(app.accounts[0]);
  const regular: Message[] = [];
  for (const [i, minutes] of [-80, 30, 70, 100].entries()) {
    const result = await app.call('room/messages', { cookie, method: 'POST', input: {
      body: '合成普通 ' + (i + 1), clientMessageId: crypto.randomUUID(), replyPolicy: 'human-only',
    } });
    assert.equal(result.status, 201);
    regular.push({ ...(result.body as Message), createdAt: new Date(stamp(minutes)).toISOString() });
  }

  const image = (await sharp({ create: { width: 120, height: 80, channels: 3, background: '#4ea174' } }).png().toBuffer()).toString('base64');
  const cursors: string[] = [];
  const archive: ArchivePage[] = [
    { entries: [entry(120, 99, null, { image, speakerId: 'a' }),
      ...Array.from({ length: 16 }, (_, i) => entry(100 + i, 98 - i, '合成填充 ' + i)),
      entry(8, 80, '同分三', { ordinal: 2, showTime: true }), entry(7, 80, '同分二', { ordinal: 2 })], more: true },
    { entries: [entry(6, 80, '同分一'), entry(5, 75, '合成只读文字'), entry(4, 55, '首次等待普通页')], more: true },
    { entries: [entry(3, 35, '合成两人成为好友', { speakerId: 'system' }), entry(2, 10, '第二次等待普通页')], more: true },
    { entries: [entry(1, -100, '最早的合成记录')], more: false },
  ];
  const cursor = (item: ArchiveEntry) => new URLSearchParams({
    before_at: String(item.at), before_ordinal: String(item.ordinal), before_id: item.id,
  }).toString();
  const steps: string[] = [];
  await page.route('**/api/room/archive*', async route => {
    assert.equal(route.request().method(), 'GET');
    cursors.push(new URL(route.request().url()).searchParams.toString());
    steps.push('archive');
    await route.fulfill({ json: archive[cursors.length - 1] });
  });
  await page.route('**/api/room/messages*', async route => {
    const query = new URL(route.request().url()).searchParams;
    if (route.request().method() !== 'GET' || query.has('after_seq')) return route.continue();
    const before = query.get('before_seq');
    steps.push(before ? 'before:' + before : 'latest');
    if (before === '3') await route.fulfill({ json: { messages: regular.slice(1, 2), more: true } });
    else if (before === '2') await route.fulfill({ json: { messages: regular.slice(0, 1), more: false } });
    else {
      assert.equal(before, null);
      await route.fulfill({ json: { messages: regular.slice(2), more: true } });
    }
  });

  await page.goto(app.origin);
  await page.getByLabel('账号', { exact: true }).fill(app.accounts[0].login);
  await page.getByLabel('密码', { exact: true }).fill(app.accounts[0].password);
  await button(page, '登录').click();

  const timeline = page.locator('.timeline');
  const archiveRow = (text: string) => timeline.locator('.archive-entry').filter({ hasText: text });
  const textRows = timeline.locator('li.line .bubble.text p, li.archive-system p');
  const texts = () => textRows.allTextContents();
  const older = button(page, '更早消息');
  await archiveRow('同分三').waitFor();
  await timeline.getByText('合成普通 4', { exact: true }).waitFor();
  assert.deepEqual((await texts()).slice(0, 3), ['合成普通 3', '同分二', '同分三']);
  assert.equal(await archiveRow('同分二').locator('time').count(), 0);
  assert.equal(await archiveRow('同分三').locator('time').innerText(), '01:20');
  assert.deepEqual(await timeline.locator('.date span').allTextContents(), ['2025年1月14日']);
  assert.equal(await archiveRow('同分二').locator('.portrait.face1').count(), 1);

  const tile = timeline.locator('.archive-entry.mine img[alt="图片消息"]');
  await tile.scrollIntoViewIfNeeded();
  assert.equal(await tile.evaluate(async node => {
    const img = node as HTMLImageElement;
    await img.decode();
    return img.naturalWidth;
  }), 120);
  assert.match(await tile.getAttribute('src') ?? '', /^blob:/);
  await timeline.locator('.archive-entry.mine').getByRole('button', { name: '查看大图' }).click();
  const viewer = page.getByRole('dialog', { name: '图片大图' });
  await viewer.waitFor();
  assert.equal(await viewer.getByRole('button', { name: '查看原消息' }).count(), 0);
  await viewer.getByRole('button', { name: '放大图片' }).click();
  await viewer.getByRole('button', { name: '还原图片' }).waitFor();
  await button(page, '关闭大图').click();

  await older.click();
  const readOnly = archiveRow('合成只读文字');
  await readOnly.waitFor();
  assert.deepEqual((await texts()).slice(0, 5), ['合成普通 3', '合成只读文字', '同分一', '同分二', '同分三']);
  assert.equal(await archiveRow('首次等待普通页').count(), 0);
  assert.equal(await readOnly.locator('p').evaluate(p => getComputedStyle(p).userSelect), 'text');
  await readOnly.locator('p').click({ button: 'right' });
  assert.equal(await page.locator('.actions-list').count(), 0);
  assert.equal(await timeline.locator('.archive-entry [data-unread-seq], .archive-entry .read-dot').count(), 0);

  await older.click();
  await archiveRow('首次等待普通页').waitFor();
  assert.deepEqual((await texts()).slice(0, 3), ['合成普通 2', '首次等待普通页', '合成普通 3']);
  await older.click();
  const system = archiveRow('合成两人成为好友');
  await system.waitFor();
  assert.equal(await system.locator('.portrait').count(), 0);
  assert.equal(await system.evaluate(row => getComputedStyle(row).justifyContent), 'center');
  assert.equal(await archiveRow('第二次等待普通页').count(), 0);

  await older.click();
  await archiveRow('第二次等待普通页').waitFor();
  assert.deepEqual((await texts()).slice(0, 4), ['合成普通 1', '第二次等待普通页', '合成普通 2', '合成两人成为好友']);
  await older.scrollIntoViewIfNeeded();
  const firstRegular = timeline.getByText('合成普通 1', { exact: true });
  const top = (await firstRegular.boundingBox())!.y;
  await older.click();
  await archiveRow('最早的合成记录').waitFor();
  assert.equal(await older.count(), 0);
  assert.deepEqual((await texts()).slice(0, 3), ['最早的合成记录', '合成普通 1', '第二次等待普通页']);
  assert.ok(Math.abs((await firstRegular.boundingBox())!.y - top) <= 2, '加载更早历史后应保持当前消息的位置');
  assert.equal(await timeline.locator('.date span', { hasText: '2025年1月13日' }).count(), 1);
  assert.equal(await page.getByText(/\d+ 条新消息/).count(), 0);
  assert.deepEqual(steps.slice(2), ['archive', 'before:3', 'archive', 'before:2', 'archive']);
  assert.deepEqual(cursors, ['', ...archive.slice(0, -1).map(p => cursor(p.entries.at(-1)!))]);

  await page.getByLabel('消息', { exact: true }).fill('合成普通新消息');
  await button(page, '发送').click();
  await timeline.locator('li[id]').getByText('合成普通新消息', { exact: true }).waitFor();
  assert.equal((await texts()).at(-1), '合成普通新消息');
});

test('已经打开的手机在回到前台后能找到新归档，草稿与当前消息不受影响', async t => {
  const app = await boot({assets:await loadAssets()});
  t.after(app.cleanup);
  const browser = await launch();
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:390,height:780},hasTouch:true,timezoneId:'Asia/Shanghai'});
  page.setDefaultTimeout(4500);
  const first=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/room/archive' && r.ok());
  await page.goto(app.origin);
  await page.getByLabel('账号',{exact:true}).fill(app.accounts[0].login);
  await page.getByLabel('密码',{exact:true}).fill(app.accounts[0].password);
  await button(page,'登录').click();
  assert.equal((await (await first).json()).entries.length,0);
  const input=page.getByLabel('消息',{exact:true});
  await input.fill('留在这里的合成草稿');
  const batch='d'.repeat(64);
  const historical=entry(304,22,'冬日的第一句合成问候',{showTime:true});
  await app.store().importArchive(batch,[historical]);
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const row=page.locator('.timeline .archive-entry').getByText(historical.text!,{exact:true});
  await row.waitFor();
  assert.equal(await input.inputValue(),'留在这里的合成草稿');
  assert.equal(await row.count(),1);
  await app.store().hideArchiveBatch(batch);
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await row.waitFor({state:'detached'});
  assert.equal(await input.inputValue(),'留在这里的合成草稿');
});
