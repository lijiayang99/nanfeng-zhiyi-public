import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BrowserContext } from 'playwright-core';
import { startChat } from '../../apps/server/http.ts';
import { loadAssets } from '../../apps/server/main.ts';
import { MediaStore } from '../../apps/server/media.ts';
import { openStore } from '../../apps/server/store.ts';
import { launch } from './browser.ts';

declare global {
  interface Window {
    testCallSocket?: WebSocket;
    testCallPeer?: RTCPeerConnection;
    testRestartOffers: number;
    testResumeCount: number;
    testAllowCandidates: () => void;
    testReleaseAnswer?: () => void;
  }
}

// Uses the same local build and fake devices as the browser acceptance suite.
test('the caller restarts ICE after a signaling disconnect or a callee ICE failure', {
  timeout: 80_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nanfeng-call-recovery-'));
  const store = await openStore(join(dir, 'db'));
  let app: Awaited<ReturnType<typeof startChat>> | undefined;
  let browser: Awaited<ReturnType<typeof launch>> | undefined;
  t.after(async () => {
    await browser?.close();
    await app?.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const started = app = await startChat(store, new MediaStore(join(dir, 'media')), await loadAssets());
  const chrome = browser = await launch({ media: true });
  const accounts = await store.seedDemo();
  const contexts: BrowserContext[] = await Promise.all(accounts.map(() => chrome.newContext({
    viewport: { width: 390, height: 844 },
    permissions: ['microphone', 'camera'],
  })));
  const [caller, callee] = await Promise.all(contexts.map(async (context, index) => {
    await context.addInitScript(() => {
      const OriginalSocket = WebSocket;
      window.WebSocket = class extends OriginalSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          if (new URL(url, location.href).pathname === '/ws') window.testCallSocket = this;
        }
      };
      window.RTCPeerConnection = new Proxy(RTCPeerConnection, {
        construct(target, args) {
          const peer = Reflect.construct(target, args) as RTCPeerConnection;
          window.testCallPeer = peer;
          return peer;
        },
      });
      window.testRestartOffers = 0;
      RTCPeerConnection.prototype.createOffer = new Proxy(RTCPeerConnection.prototype.createOffer, {
        apply(target, peer, args: [RTCOfferOptions?]) {
          if (args[0]?.iceRestart) window.testRestartOffers += 1;
          return Reflect.apply(target, peer, args);
        },
      });
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);
    await page.goto(started.origin);
    await page.getByLabel('账号').fill(accounts[index].login);
    await page.getByLabel('密码', { exact: true }).fill(accounts[index].password);
    await page.getByRole('button', { name: '登录' }).click();
    await page.getByRole('heading', { level: 1 }).waitFor();
    return page;
  }));
  const callStatus = (page: typeof caller, text: string) =>
    page.getByTestId('call-status').filter({ hasText: text }).waitFor();
  const connectCall = async () => {
    await caller.getByRole('button', { name: '发起语音通话' }).click();
    await callee.getByTestId('answer').click();
    await Promise.all([callStatus(caller, '已接通'), callStatus(callee, '已接通')]);
  };
  await connectCall();

  await caller.evaluate(() => window.testCallSocket?.close(4000, 'test reconnect'));
  await callStatus(caller, '正在恢复');
  await caller.waitForFunction(() => window.testRestartOffers > 0);
  await Promise.all([callStatus(caller, '已接通'), callStatus(callee, '已接通')]);
  assert.equal(await callee.evaluate(() => window.testRestartOffers), 0);
  await caller.getByTestId('hangup').click();
  await callee.getByTestId('call-layer').waitFor({ state: 'detached' });
  await callee.locator('.call-event').filter({ hasText: '语音通话' }).waitFor();
  assert.equal(await callee.locator('.call-event').count(), 1);

  await connectCall();
  const previousOffers = await caller.evaluate(() => window.testRestartOffers);
  await callee.evaluate(() => {
    const peer = window.testCallPeer!;
    Object.defineProperty(peer, 'iceConnectionState', { configurable: true, value: 'failed' });
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
  });
  await callStatus(callee, '正在恢复');
  await caller.waitForFunction(previous => window.testRestartOffers > previous, previousOffers);
  await callee.evaluate(() => {
    const peer = window.testCallPeer!;
    Reflect.deleteProperty(peer, 'iceConnectionState');
    peer.dispatchEvent(new Event('iceconnectionstatechange'));
  });
  await Promise.all([callStatus(caller, '已接通'), callStatus(callee, '已接通')]);
  assert.equal(await callee.evaluate(() => window.testRestartOffers), 0);
  await callee.getByTestId('hangup').click();
  await caller.getByTestId('call-layer').waitFor({ state: 'detached' });

  // Hold only the first negotiation. The page and server must exchange the
  // retry themselves, with real browser candidates and no extra invite.
  const pair=[caller,callee];
  const both=(fn:(p:typeof caller)=>Promise<unknown>)=>Promise.all(pair.map(fn));
  const quota=async (p:typeof caller)=>p.evaluate(()=>{
    for(let i=0;i<3;i++){
      const e=Object.assign(new Event('icecandidateerror'),{errorCode:486});
      window.testCallPeer!.dispatchEvent(e);
    }
  });
  async function hold(late:boolean){
    await both(p=>p.evaluate(delay=>{
      const ws=window.testCallSocket!;
      const original=WebSocket.prototype.send.bind(ws);
      window.testRestartOffers=0;
      window.testResumeCount=0;
      window.testReleaseAnswer=undefined;
      let first=true;
      ws.send=data=>{
        if(typeof data!=='string')return original(data);
        const m=JSON.parse(data);
        if(m.type==='call.resume')window.testResumeCount++;
        if(m.type!=='call.signal'||!first)return original(data);
        if(m.candidate)return;
        m.description.sdp=m.description.sdp.replace(/^a=candidate:.*\r?\n/gm,'');
        if(delay&&m.description.type==='answer'){
          window.testReleaseAnswer=()=>original(JSON.stringify(m));
        } else original(JSON.stringify(m));
      };
      window.testAllowCandidates=()=>{first=false;};
    },late));
    await caller.getByRole('button',{name:'发起语音通话'}).click();
    await callee.getByTestId('answer').click();
    await callee.waitForFunction(()=>window.testCallPeer?.localDescription?.type==='answer'&&window.testCallPeer.signalingState==='stable');
    if(late)await callee.waitForFunction(()=>!!window.testReleaseAnswer);
    else await caller.waitForFunction(()=>window.testCallPeer?.signalingState==='stable');
  }
  const hang=async()=>{
    await caller.getByTestId('hangup').click();
    await both(p=>p.getByTestId('call-layer').waitFor({state:'detached'}));
  };
  t.afterEach(async()=>{
    if(await caller.getByTestId('hangup').isVisible())await hang();
  });
  const finishRetry=async()=>{
    await both(p=>p.evaluate(()=>window.testAllowCandidates()));
    await both(p=>callStatus(p,'已接通'));
    assert.deepEqual(await both(p=>p.evaluate(()=>window.testRestartOffers)),[1,0]);
    await hang();
  };

  await t.test('仅主叫发现中转配额不足，首次应答迟到也能恢复',async()=>{
    await hold(true);
    await quota(caller);
    await caller.waitForTimeout(7200);
    assert.equal(await caller.evaluate(()=>window.testResumeCount),0);
    await callee.evaluate(()=>window.testReleaseAnswer!());
    await finishRetry();
  });
  await t.test('双端重复报告配额，原主叫只发起一次恢复协商',async()=>{
    await hold(false);
    await both(quota);
    await finishRetry();
  });
  await t.test('挂断取消待恢复任务，重拨直连不受旧事件和备用中转影响',async()=>{
    await hold(false);
    await both(quota);
    await hang();
    await both(p=>p.evaluate(()=>window.testAllowCandidates()));
    await connectCall();
    await both(quota);
    await caller.waitForTimeout(7000);
    assert.deepEqual(await both(p=>p.evaluate(()=>[window.testResumeCount,window.testRestartOffers])),[[0,0],[0,0]]);
    await both(p=>callStatus(p,'已接通'));
    await hang();
  });
});
