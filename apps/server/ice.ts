import { createHmac, randomUUID } from 'node:crypto';
import type { IceServer } from '../../packages/contracts/signaling.ts';

export function relayConfig(secret: string, ip: string): IceServer[] {
  const username = Math.floor(Date.now()/1000 + 7200) + ':' + randomUUID();
  const credential = createHmac('sha1',secret).update(username).digest('base64');
  return [
    { urls: 'stun:' + ip + ':3478' },
    { urls: ['turn:' + ip + ':3478?transport=udp', 'turn:' + ip + ':3478?transport=tcp'], username, credential },
  ];
}
