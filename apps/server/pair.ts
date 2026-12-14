import { createServer } from 'node:net';
import type { Store } from './store.ts';

// Local recovery only, under systemd's private 0700 runtime directory.
// Keep the legacy socket path so both sides of a program rollback can start.
export function recoverySocket(path: string, store: Store) {
  return createServer({allowHalfOpen:true}, socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      data += chunk;
      if (data.length>2048) socket.destroy();
    });
    socket.on('end', async () => {
      if (socket.destroyed) return;
      try {
        const password = JSON.parse(data);
        if (typeof password !== 'string' || !password) throw new Error();
        const settings = await store.loginSettings();
        const status = await store.setLogin(null,{...settings,password,current:''});
        socket.end(status==='ok' ? 'ok' : 'error');
      } catch { socket.end('error'); }
    });
  }).listen(path);
}
