import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';

export const pushSchema = `
  CREATE TABLE IF NOT EXISTS push_identity (
    singleton boolean PRIMARY KEY CHECK (singleton),
    private_key bytea NOT NULL
  );
  CREATE TABLE IF NOT EXISTS push_devices (
    digest text PRIMARY KEY REFERENCES sessions(digest) ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE,
    revision uuid NOT NULL
  );
`;

// An endpoint is a private capability. Never log it or send it to another origin.
function provider(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[!-~]+$/.test(value)) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.href !== value || url.username || url.password || url.hash || url.port) return null;
  const { hostname, pathname } = url;
  if (hostname === 'fcm.googleapis.com' && /^\/fcm\/send\/[^/]+$/.test(pathname)) return url;
  if (hostname === 'updates.push.services.mozilla.com' && /^\/wpush\/v[12]\/[^/]+$/.test(pathname)) return url;
  if (hostname === 'web.push.apple.com' && /^\/[^/]+$/.test(pathname)) return url;
  if (/^[a-z0-9-]+\.notify\.windows\.com$/.test(hostname) && pathname === '/w/' && url.searchParams.has('token')) return url;
  return null;
}

async function identity(db: PGlite) {
  const load = async () => (await db.query<{ private_key: Uint8Array }>(
    'SELECT private_key FROM push_identity WHERE singleton')).rows[0];
  let row = await load();
  if (!row) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await db.query('INSERT INTO push_identity VALUES (true, $1) ON CONFLICT DO NOTHING',
      [pair.privateKey.export({ type: 'pkcs8', format: 'der' })]);
    row = await load();
  }
  const key = createPrivateKey({ key: Buffer.from(row.private_key), format: 'der', type: 'pkcs8' });
  const { x, y } = createPublicKey(key).export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64url');
  return { key, publicKey };
}

function authorization(keys: Awaited<ReturnType<typeof identity>>, origin: string) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ typ: 'JWT', alg: 'ES256' });
  const claims = encode({ aud: origin, exp: Math.floor(Date.now() / 1000) + 3600, sub: process.env.NF_PUSH_SUBJECT || 'https://example.invalid/' });
  const payload = header + '.' + claims;
  const signature = sign('sha256', Buffer.from(payload), { key: keys.key, dsaEncoding: 'ieee-p1363' });
  return 'vapid t=' + payload + '.' + signature.toString('base64url') + ', k=' + keys.publicKey;
}

type Transport = (url: URL, init: RequestInit) => Promise<Response>;
export function createPush(db: PGlite, send: Transport = fetch) {
  type Device = {endpoint:string; revision:string};
  async function deliver(row:Device,keys:Awaited<ReturnType<typeof identity>>,test=false) {
    const endpoint = provider(row.endpoint);
    if (!endpoint) return 'expired';
    for (let attempt=0; attempt<2; attempt++) {
      // Check again on retry in case of logout, renewal or reassignment.
      const current = await db.query(`SELECT 1 FROM push_devices JOIN sessions USING (digest)
        WHERE revision = $1 AND expires_at > clock_timestamp()`, [row.revision]);
      if (!current.rows.length) return 'expired';
      const response = await send(endpoint, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
        headers:{TTL:'120', Topic:test?'device-test':'new-message', Authorization:authorization(keys,endpoint.origin)},
      }).catch(()=>null);
      await response?.body?.cancel();
      if (response?.ok) return 'accepted';
      if (response?.status===404 || response?.status===410) {
        await db.query('DELETE FROM push_devices WHERE revision = $1',[row.revision]);
        return 'expired';
      }
      if (test || attempt || !response || response.status<500 || response.headers.has('Retry-After')) break;
      await new Promise(resolve=>setTimeout(resolve,1500));
    }
    return 'unavailable';
  }
  return {
    async status(digest: string) {
      const { publicKey } = await identity(db);
      const { rows } = await db.query<Device>(`SELECT endpoint, revision FROM push_devices JOIN sessions USING (digest)
        WHERE digest = $1 AND expires_at > clock_timestamp()`, [digest]);
      return { publicKey, enabled: rows.length > 0, ...(rows.length ?
        {revision:rows[0].revision, fingerprint:createHash('sha256').update(rows[0].endpoint).digest('hex')} : {}) };
    },
    async testDevice(digest:string) {
      const {rows} = await db.query<Device>(`SELECT endpoint,revision FROM push_devices JOIN sessions USING(digest)
        WHERE digest=$1 AND expires_at>clock_timestamp()`,[digest]);
      if (!rows.length) return 'expired';
      return deliver(rows[0],await identity(db),true);
    },
    async subscribe(digest: string, endpoint: unknown, expected?: string | null) {
      const url = provider(endpoint);
      if (!url) return false;
      return db.transaction(async tx => {
        const { rows } = await tx.query(`SELECT 1 FROM sessions WHERE digest = $1
          AND expires_at > clock_timestamp() FOR UPDATE`, [digest]);
        if (!rows.length) return false;
        if (expected !== undefined) {
          const current = await tx.query<{revision:string}>('SELECT revision FROM push_devices WHERE digest=$1', [digest]);
          if ((current.rows[0]?.revision ?? null) !== expected) return 'conflict' as const;
        }
        // One installation can only receive notifications for its current session.
        await tx.query('DELETE FROM push_devices WHERE digest = $1 OR endpoint = $2', [digest, url.href]);
        await tx.query('INSERT INTO push_devices VALUES ($1, $2, gen_random_uuid())', [digest, url.href]);
        return true;
      });
    },
    async unsubscribe(digest: string, expected?: string) {
      const removed = await db.query(`DELETE FROM push_devices
        WHERE digest = $1 AND ($2::uuid IS NULL OR revision = $2) RETURNING 1`, [digest, expected ?? null]);
      return expected === undefined || removed.rows.length > 0;
    },
    async notify(recipient: string) {
      const { rows } = await db.query<{ endpoint: string; revision: string }>(`
        SELECT endpoint, revision FROM push_devices JOIN sessions USING (digest)
        WHERE user_id = $1 AND expires_at > clock_timestamp()`, [recipient]);
      if (!rows.length) return;
      const keys = await identity(db);
      await Promise.allSettled(rows.map(row=>deliver(row,keys)));
    },
  };
}
