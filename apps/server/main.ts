import {collectVideos} from './video/promote.ts';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import type { IceServer } from '../../packages/contracts/signaling.ts';
import { startChat, type Assets } from './http.ts';
import { MediaStore } from './media.ts';
import { openStore } from './store.ts';

export async function loadAssets(directory = new URL('../../dist/', import.meta.url)): Promise<Assets> {
  const assets = new Map([['/', { body: await readFile(new URL('index.html', directory)), contentType: 'text/html; charset=utf-8' }]]);
  const mime: Record<string, string> = {
    js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
    webp: 'image/webp', svg: 'image/svg+xml', png: 'image/png', avif: 'image/avif',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', woff2: 'font/woff2', woff: 'font/woff',
  };
  for (const entry of await readdir(new URL('assets/', directory), { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const ext = entry.name.split('.').pop()!.toLowerCase();
    if (!Object.hasOwn(mime, ext)) continue;
    const path = `assets/${encodeURIComponent(entry.name)}`;
    assets.set(`/${path}`, { body: await readFile(new URL(path, directory)), contentType: mime[ext] });
  }
  const root = await readdir(directory);
  if (root.includes('manifest.webmanifest') && root.includes('push-sw.js')) {
    assets.set('/manifest.webmanifest', {body:await readFile(new URL('manifest.webmanifest',directory)), contentType:'application/manifest+json'});
    assets.set('/push-sw.js', {body:await readFile(new URL('push-sw.js',directory)), contentType:mime.js});
    for (const name of ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'favicon.png']) {
      const icon = { body: await readFile(new URL(name, directory)), contentType: mime.png };
      assets.set('/' + name, icon);
      if (name === 'apple-touch-icon.png') {
        for (const alias of ['apple-touch-icon-precomposed', 'apple-touch-icon-180x180', 'apple-touch-icon-180x180-precomposed']) {
          assets.set('/' + alias + '.png', icon);
        }
      }
      if (name === 'favicon.png') assets.set('/favicon.ico', icon);
    }
  }
  return assets;
}

// Unbound uploads older than this are removed from disk and database.
const ORPHAN_AGE_MS = 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 15 * 60 * 1000;

// Optional STUN/TURN list for real phones, e.g.
// R2_ICE_SERVERS='[{"urls":"stun:example.org:3478"}]'. TURN short-lived
// credentials are not issued yet; this only forwards a static local config.
function iceServers(): IceServer[] {
  const raw = process.env.R2_ICE_SERVERS;
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) throw new Error('not an array');
    const servers = value.filter((item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item) &&
      (typeof (item as Record<string, unknown>).urls === 'string' || Array.isArray((item as Record<string, unknown>).urls)));
    if (!servers.length) throw new Error('no usable server');
    return servers as unknown as IceServer[];
  } catch {
    console.warn('R2_ICE_SERVERS 格式无效，通话按无 STUN/TURN 运行。');
    return [];
  }
}

function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal)
    .map(item => item.address);
}

async function tlsOptions(): Promise<{ cert: Buffer; key: Buffer } | null> {
  try {
    return { cert: await readFile('data/tls/cert.pem'), key: await readFile('data/tls/key.pem') };
  } catch {
    return null;
  }
}

export function startSweep(store: Awaited<ReturnType<typeof openStore>>, media: MediaStore) {
  const sweep = setInterval(() => {
    void (async () => {
      try {
        const cutoff = new Date(Date.now() - ORPHAN_AGE_MS);
        const keys = await store.deleteOrphans(cutoff);
        for (const key of keys) await media.remove(key);
        await sweepAlbum(store, media, cutoff);
        await collectVideos(store,media.root);
      } catch { /* next sweep retries; orphan cleanup must not crash the server */ }
    })();
  }, SWEEP_INTERVAL_MS);
  sweep.unref();
  return sweep;
}

export async function sweepAlbum(store: Awaited<ReturnType<typeof openStore>>, media: MediaStore, cutoff: Date) {
  for (const key of await store.albumFilesToSweep(cutoff)) {
    try {
      await media.unlink(key);
      await store.clearSweptAlbumFile(key);
    } catch { /* Keep the reference to retry filesystem or database failures. */ }
  }
}

if (import.meta.main) {
  const assets = await loadAssets();
  await mkdir('data', { recursive: true, mode: 0o700 });
  const store = await openStore('data/demo');
  const media = new MediaStore('data/media');
  const tls = await tlsOptions();
  const httpsPort = Number(process.env.R2_HTTPS_PORT ?? 4174);
  const lan = lanAddresses();
  try {
    const accounts = await store.seedDemo();
    const app = await startChat(store, media, assets, {
      port: 4173,
      iceServers: iceServers(),
      ...(tls && Number.isInteger(httpsPort) && httpsPort > 0 && httpsPort < 65_536
        ? { https: { port: httpsPort, cert: tls.cert, key: tls.key, hosts: lan } }
        : {}),
    });
    console.log(`R2 本地合成数据演示（本机）：${app.origin}`);
    if (app.httpsOrigin) {
      const via = lan.length ? `https://${lan[0]}:${app.httpsPort}` : '（未发现局域网 IPv4）';
      console.log(`手机局域网入口：${via}`);
      for (const ip of lan.slice(1)) console.log(`  也可用：https://${ip}:${app.httpsPort}`);
      console.log('自签证书首次打开需在浏览器选择“继续访问”；仅本机所在局域网可访问。');
    } else {
      console.log('未发现 data/tls 证书，未开启局域网 HTTPS；运行 npm run tls:dev 生成自签证书。');
    }
    for (const account of accounts) console.log(`演示账号 ${account.login} / ${account.password}`);
    if (!accounts.length) console.log('沿用首次启动时显示的演示账号。');
    console.log('本地媒体目录 data/media；删除 data/ 可重置账号、消息和附件。');
    const sweep = startSweep(store, media);
    const stop = async () => { clearInterval(sweep); await app.close(); await store.close(); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  } catch (error) {
    await store.close();
    console.error('R2 无法启动（请确认 4173 未被占用、仅运行一个实例）。', error instanceof Error ? error.message : '');
    process.exitCode = 1;
  }
}
