import {cloudVoice} from './voice-cloud.ts';
import {cloudDelivery} from './video/cloud-delivery.ts';
import {clipMaintenance,markColdReady} from './video/maintenance.ts';
import { archiveSocket } from './archive-admin.ts';
import { callGuard } from './call-guard.ts';
import { snapshotSocket } from './snapshot.ts';
import { openCode } from './lamp.ts';
import { relayConfig } from './ice.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { startChat } from './http.ts';
import { loadAssets, startSweep } from './main.ts';
import { MediaStore } from './media.ts';
import { recoverySocket } from './pair.ts';
import { openStore } from './store.ts';

const { CREDENTIALS_DIRECTORY, RUNTIME_DIRECTORY, STATE_DIRECTORY, NF_IP } = process.env;
if (!CREDENTIALS_DIRECTORY || !RUNTIME_DIRECTORY || !STATE_DIRECTORY || !NF_IP) {
  throw new Error('Missing systemd service configuration');
}
sharp.cache(false);
sharp.concurrency(1);
const cert = await readFile(join(CREDENTIALS_DIRECTORY, 'chain'));
const key = await readFile(join(CREDENTIALS_DIRECTORY, 'key'));
const assets = await loadAssets();
const relay = (await readFile(join(CREDENTIALS_DIRECTORY, 'relay'),'utf8')).trim().split('=')[1];
const keyGo = (await readFile(join(CREDENTIALS_DIRECTORY,'go'),'utf8').catch(() => '')).trim();
const store = await openStore(join(STATE_DIRECTORY, 'db'), Date.now, keyGo ? openCode(keyGo) : undefined);
const media = new MediaStore(join(STATE_DIRECTORY, 'media'));
try {
  // Cloud logins only accept the room password and initials. Never print or accept the seed passwords.
  await store.seedDemo();
  await media.init();
  const clips=clipMaintenance(store,STATE_DIRECTORY,'/var/lib/nanfeng-clips/pending');
  await clips.begin();
  // A failed private socket must not prevent either member chatting.
  const voice=await cloudVoice(RUNTIME_DIRECTORY).catch(()=>undefined);
  const app = await startChat(store, media, assets, {
    transcribe:voice?.transcribe,
    delivery:cloudDelivery(RUNTIME_DIRECTORY),
    iceServers: () => relayConfig(relay, NF_IP),
    cloud: { host: NF_IP },
    callGuard: callGuard(RUNTIME_DIRECTORY),
    https: { cert, key, port: 443 },
  });
  const admin = recoverySocket(join(RUNTIME_DIRECTORY, 'pair.sock'), store);
  const archive = archiveSocket(join(RUNTIME_DIRECTORY, 'archive.sock'), store);
  const backup = snapshotSocket(join(RUNTIME_DIRECTORY,'snapshot.sock'), STATE_DIRECTORY, path=>store.snapshot(media.root,path));
  const sweep = startSweep(store, media);
  process.once('SIGTERM', async () => {
    voice?.close();
    admin.close();
    archive.close();
    backup.close();
    clearInterval(sweep);
    await app.close();
    const verified=await clips.beforeCold().catch(()=>{
      console.error('Short clip integrity not confirmed; cold backup withheld.');
      return false;
    });
    await store.close();
    if(verified)await markColdReady(STATE_DIRECTORY);
  });
} catch {
  await store.close();
  console.error('Cloud startup failed.');
  process.exit(1);
}
