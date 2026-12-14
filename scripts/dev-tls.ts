import { execFileSync } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';

// Local self-signed certificate for phone testing over the LAN. The key and
// certificate live under ignored data/tls; nothing here is for deployment.
const dir = 'data/tls';
const cert = join(dir, 'cert.pem');
const key = join(dir, 'key.pem');
const force = process.argv.includes('--force');

function lanAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap(list => list ?? [])
    .filter(item => item.family === 'IPv4' && !item.internal)
    .map(item => item.address);
}

if (!force) {
  try {
    await access(cert);
    await access(key);
    console.log('已存在 data/tls/cert.pem 与 key.pem；如需重新生成请加 --force（手机需要重新接受证书）。');
    process.exit(0);
  } catch { /* generate below */ }
}
await mkdir(dir, { recursive: true, mode: 0o700 });
const ips = lanAddresses();
const san = ['IP:127.0.0.1', 'DNS:localhost', ...ips.map(ip => `IP:${ip}`)].join(',');
execFileSync('openssl', [
  'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '365',
  '-keyout', key, '-out', cert, '-subj', '/CN=nan-feng-local', '-addext', `subjectAltName=${san}`,
], { stdio: 'inherit' });
console.log(`已生成自签证书：${cert}（有效期 365 天）`);
console.log(`证书覆盖地址：127.0.0.1、localhost${ips.length ? `、${ips.join('、')}` : ''}`);
console.log('手机上首次打开 https://<局域网IP>:4174 会提示证书不受信任，选择继续访问即可。');
