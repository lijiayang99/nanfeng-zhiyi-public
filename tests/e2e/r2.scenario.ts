import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContext, Page } from 'playwright-core';
import sharp from 'sharp';
import { startChat } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { MediaStore } from '../../apps/server/media.ts';
import { openStore } from '../../apps/server/store.ts';
import { launch } from './browser.ts';

type Account = { login: string; password: string };

async function login(context: BrowserContext, origin: string, account: Account) {
  const page = await context.newPage();
  await page.goto(`${origin}/`);
  await page.getByLabel('账号').fill(account.login);
  await page.getByLabel('密码', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登录' }).click();
  await page.getByRole('heading', { level: 1, name: account.login === 'demo-a' ? '小白' : '小橙' }).waitFor();
  await page.getByRole('status').filter({ hasText: /已连接|不在线/ }).waitFor({ timeout: 15_000 });
  return page;
}
async function waitCallEnabled(page: Page) {
  await page.waitForFunction(() => {
    const button = document.querySelector('[aria-label="发起语音通话"]');
    return Boolean(button) && !button!.hasAttribute('disabled');
  }, undefined, { timeout: 15_000 });
}
async function waitCallStatus(page: Page, text: string) {
  await page.getByTestId('call-status').filter({ hasText: text }).waitFor({ timeout: 20_000 });
}

test('R2 双会话浏览器验收：图片、语音、语音通话、视频通话与挂断', { timeout: 180_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nan-feng-r2-browser-'));
  const store = await openStore(join(dir, 'db'));
  const media = new MediaStore(join(dir, 'media'));
  const app = await startChat(store, media, await loadAssets());
  const browser = await launch({ media: true });
  let contexts: BrowserContext[] = [];
  try {
    const accounts = await store.seedDemo();
    const aContext = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'] });
    const bContext = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['camera', 'microphone'] });
    contexts = [aContext, bContext];
    const [a, b] = await Promise.all([login(aContext, app.origin, accounts[0]), login(bContext, app.origin, accounts[1])]);
    await waitCallEnabled(a);
    await waitCallEnabled(b);

    // 图片消息：选择、预览、发送、对方实收并可看大图。
    const photo = join(dir, 'photo.jpg');
    await writeFile(photo, await sharp({ create: { width: 900, height: 600, channels: 3, background: '#f7dfca' } }).jpeg().toBuffer());
    await a.locator('input[type=file]').setInputFiles(photo);
    await a.locator('.photo-tile img').waitFor();
    await a.getByTestId('send-media').click();
    await b.waitForFunction(() => {
      const image = document.querySelector('img[alt="图片消息"]') as HTMLImageElement | null;
      return Boolean(image?.complete && image.naturalWidth > 0);
    }, undefined, { timeout: 20_000 });
    await a.waitForFunction(() => {
      const image = document.querySelector('img[alt="图片消息"]') as HTMLImageElement | null;
      return Boolean(image?.complete && image.naturalWidth > 0);
    }, undefined, { timeout: 20_000 });
    await b.locator('img[alt="图片消息"]').click();
    await b.locator('.image-viewer img[alt="图片大图"]').waitFor();
    await b.locator('.viewer-close').click();
    await b.locator('.image-viewer').waitFor({ state: 'detached' });

    // 语音消息：按住录音、松开生成待发送语音、发送后对方可加载。
    const record = a.getByRole('button', { name: '录制语音' });
    await record.hover();
    await a.mouse.down();
    await a.waitForTimeout(1200);
    await a.mouse.up();
    await a.locator('audio[aria-label="待发送语音预览"]').waitFor({ timeout: 10_000 });
    await a.getByTestId('send-media').click();
    await b.waitForFunction(() => {
      const audio = document.querySelector('audio[aria-label="语音消息"]') as HTMLAudioElement | null;
      return Boolean(audio && audio.readyState >= 1 && audio.src.startsWith(location.origin));
    }, undefined, { timeout: 20_000 });

    await b.getByRole('button', { name: '播放语音' }).click();
    await b.waitForFunction(() => (document.querySelector('audio[aria-label="语音消息"]') as HTMLAudioElement).currentTime > 0);
    // 语音通话：接听、连接、挂断，双方各留一条通话记录。
    await a.getByRole('button', { name: '发起语音通话' }).click();
    await b.getByTestId('answer').click();
    await waitCallStatus(a, '已接通');
    await waitCallStatus(b, '已接通');
    await a.getByTestId('minimize-call').click();
    await a.getByTestId('restore-call').waitFor();
    await a.getByLabel('消息', {exact: true}).fill('通话中也能写消息');
    await a.getByTestId('restore-call').click();
    await waitCallStatus(a, '已接通');
    await a.getByTestId('hangup').click();
    await a.getByTestId('call-layer').waitFor({ state: 'detached', timeout: 15_000 });
    await b.getByTestId('call-layer').waitFor({ state: 'detached', timeout: 15_000 });
    await a.locator('.call-event').filter({ hasText: '语音通话' }).waitFor();
    await b.locator('.call-event').filter({ hasText: '语音通话' }).waitFor();

    // 视频通话：远端视频确实有画面。
    await a.getByRole('button', { name: '发起视频通话' }).click();
    await b.getByTestId('answer').click();
    await waitCallStatus(a, '已接通');
    await b.waitForFunction(() => {
      const video = document.querySelector('[data-testid="remote-video"]') as HTMLVideoElement | null;
      return Boolean(video && video.videoWidth > 0);
    }, undefined, { timeout: 20_000 });
    await a.getByTestId('hangup').click();
    await a.getByTestId('call-layer').waitFor({ state: 'detached', timeout: 15_000 });
    await b.getByTestId('call-layer').waitFor({ state: 'detached', timeout: 15_000 });
    await b.locator('.call-event').filter({ hasText: '视频通话' }).waitFor();

    // 刷新后通话记录仍在，且每条只出现一次。
    await b.reload();
    await b.getByRole('heading', { level: 1, name: '小橙' }).waitFor();
    await b.getByRole('status').filter({ hasText: /已连接|不在线/ }).waitFor({ timeout: 15_000 });
    await b.locator('.call-event').first().waitFor();
    const callEvents = await b.locator('.call-event').allTextContents();
    assert.equal(callEvents.filter(text => text.includes('语音通话')).length, 1);
    assert.equal(callEvents.filter(text => text.includes('视频通话')).length, 1);
    assert.equal(await b.locator('img[alt="图片消息"]').count(), 1);
    assert.equal(await b.locator('audio[aria-label="语音消息"]').count(), 1);

    // 第三方无会话不能读取附件。
    const attachmentId = await a.evaluate(async () => {
      const page = await (await fetch('/api/room/messages')).json() as { messages: Array<{ attachment: { id: string } | null }> };
      return page.messages.find(message => message.attachment)?.attachment?.id ?? '';
    });
    assert.ok(attachmentId);
    const outsider = await browser.newContext();
    contexts.push(outsider);
    const stranger = await outsider.newPage();
    await stranger.goto(`${app.origin}/`);
    const attachmentStatus = await stranger.evaluate(async id => (await fetch(`/api/room/attachments/${id}`)).status, attachmentId);
    assert.equal(attachmentStatus, 401);
    console.log('R2 browser acceptance passed: image, voice, audio call, video call, hangup, auth');
  } finally {
    for (const context of contexts) await context.close().catch(() => undefined);
    await browser.close();
    await app.close();
    await store.close();
    assert.match(dir.split('/').at(-1)!, /^nan-feng-r2-browser-[A-Za-z0-9]+$/);
    await rm(dir, { recursive: true });
  }
});
