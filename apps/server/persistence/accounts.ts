import type { PGlite, Transaction } from '@electric-sql/pglite';
import { argon2, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Look, Room } from '../../../packages/contracts/chat.ts';
import { lockRoom } from './room.ts';

export const accountsSchema = `
  CREATE TABLE IF NOT EXISTS participants (
    id text PRIMARY KEY CHECK (id IN ('a', 'b')),
    name text NOT NULL,
    login text NOT NULL UNIQUE,
    salt bytea NOT NULL,
    password_hash bytea NOT NULL
  );
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS appearance jsonb;
  ALTER TABLE participants ADD COLUMN IF NOT EXISTS portraits jsonb;
  CREATE TABLE IF NOT EXISTS room_login (
    room integer PRIMARY KEY CHECK (room=1),
    a text NOT NULL, b text NOT NULL CHECK (a<>b),
    salt bytea NOT NULL, secret bytea NOT NULL,
    revision integer NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    digest text PRIMARY KEY,
    user_id text NOT NULL REFERENCES participants(id),
    expires_at timestamptz NOT NULL
  );
  -- NULL means a pre-upgrade session. Preserve its original deadline until explicitly trusted.
  ALTER TABLE sessions ADD COLUMN IF NOT EXISTS remembered boolean;`;

const DAY_SECONDS = 24 * 60 * 60;
const REMEMBER_SECONDS = 365 * DAY_SECONDS;
type SessionRow = { id: string; expiresAt: Date; remembered: boolean | null };
type PortraitId = 'a' | 'b';
type Portraits = Partial<Record<PortraitId, string>>;
export function tokenDigest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function hashPassword(password: string, nonce: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: Buffer.from(password), nonce, parallelism: 1,
      tagLength: 32, memory: 19456, passes: 2 }, (err, result) => err ? reject(err) : resolve(result));
  });
}

export async function lockSession(tx: Transaction, digest: string, trustedOnly = false) {
  const { rows } = await tx.query<{ user_id: string }>(`SELECT user_id FROM sessions
    WHERE digest = $1 AND expires_at > clock_timestamp() AND (NOT $2::boolean OR remembered IS TRUE) FOR UPDATE`, [digest, trustedOnly]);
  return rows[0]?.user_id;
}

export function createAccounts(db: PGlite) {
  type Access = {a:string; b:string; revision:number; salt:Uint8Array; secret:Uint8Array};
  async function credentials() {
    const {rows} = await db.query<Access>('SELECT * FROM room_login WHERE room=1');
    return rows[0] as Access | undefined;
  }
  async function createSession(id: string, remember: boolean): Promise<{memberId: string; token: string; maxAge: number | null}>;
  async function createSession(id: string, remember: boolean, revision: number): Promise<{memberId: string; token: string; maxAge: number | null} | null>;
  async function createSession(id: string, remember: boolean, revision?: number) {
    const token = randomBytes(32).toString('base64url');
    const lifetime = remember ? REMEMBER_SECONDS : DAY_SECONDS;
    return db.transaction(async tx => {
      await tx.query('DELETE FROM sessions WHERE expires_at <= clock_timestamp()');
      if (revision !== undefined && !(await tx.query(
        'SELECT 1 FROM room_login WHERE room=1 AND revision=$1 FOR UPDATE',[revision])).rows.length) return null;
      await tx.query(`INSERT INTO sessions (digest, user_id, expires_at, remembered)
        VALUES ($1, $2, clock_timestamp() + $3 * interval '1 second', $4)`,
        [tokenDigest(token), id, lifetime, remember]);
      return { memberId:id, token, maxAge: remember ? lifetime : null };
    });
  }
  return {
    async loginSettings() {
      const row = await credentials();
      return row ? {a:row.a,b:row.b,revision:row.revision} : {a:'AA',b:'BB',revision:0};
    },
    async sharedLogin(initials: string, password: string, remember: boolean) {
      const row = await credentials();
      const name = initials.trim().toUpperCase();
      const hash = await hashPassword(password, row ? Buffer.from(row.salt) : Buffer.alloc(16));
      if (!row || !timingSafeEqual(hash,row.secret)) return null;
      const id = name === row.a ? 'a' : name === row.b ? 'b' : null;
      return id && createSession(id,remember,row.revision);
    },
    // Only the private server-side recovery socket can omit the session.
    async setLogin(digest: string | null, input: {a:string;b:string;revision:number;password:string;current:string}) {
      const {a,b,revision,password,current} = input;
      if (![a,b].every(s => /^[A-Z]{1,12}$/.test(s)) || a === b || password.length > 128 ||
        (!revision || password) && (password.trim().length < 8 || !password.isWellFormed())) return 'invalid';
      const row = await credentials();
      if ((row?.revision ?? 0) !== revision) return 'conflict';
      if (digest !== null && row && !timingSafeEqual(await hashPassword(current,Buffer.from(row.salt)),row.secret)) return 'wrong';
      const salt = password ? randomBytes(16) : row!.salt;
      const secret = password ? await hashPassword(password,Buffer.from(salt)) : row!.secret;
      return db.transaction(async tx=>{
        if (digest !== null && !await lockSession(tx,digest,true)) return 'forbidden' as const;
        await lockRoom(tx);
        const result = revision === 0
          ? await tx.query(`INSERT INTO room_login(room,a,b,salt,secret,revision) VALUES(1,$1,$2,$3,$4,1)
              ON CONFLICT DO NOTHING RETURNING revision`,[a,b,salt,secret])
          : await tx.query(`UPDATE room_login SET a=$1,b=$2,salt=$3,secret=$4,revision=revision+1
              WHERE room=1 AND revision=$5 RETURNING revision`,[a,b,salt,secret,revision]);
        return result.rows.length ? 'ok' as const : 'conflict' as const;
      });
    },
    async seedDemo() {
      if ((await db.query('SELECT 1 FROM participants LIMIT 1')).rows.length) return [];
      const accounts = await Promise.all([
        { id: 'a', name: '小橙', login: 'demo-a' }, { id: 'b', name: '小白', login: 'demo-b' },
      ].map(async (person) => {
        const password = randomBytes(18).toString('base64url');
        const salt = randomBytes(16);
        return { ...person, password, salt, hash: await hashPassword(password, salt) };
      }));
      await db.transaction(async (tx) => {
        for (const { id, name, login, salt, hash } of accounts) {
          await tx.query('INSERT INTO participants (id,name,login,salt,password_hash) VALUES ($1, $2, $3, $4, $5)', [id, name, login, salt, hash]);
        }
        await tx.query('INSERT INTO duty_states(id) SELECT id FROM participants ON CONFLICT DO NOTHING');
      });
      return accounts.map(({ login, password }) => ({ login, password }));
    },
    async signIn(login: string, password: string, remember = true) {
      const { rows: [account] } = await db.query<{ id: string; salt: Uint8Array; password_hash: Uint8Array }>(
        'SELECT id, salt, password_hash FROM participants WHERE login = $1', [login]);
      const computed = await hashPassword(password, account ? Buffer.from(account.salt) : Buffer.alloc(16));
      if (!account || !timingSafeEqual(computed, account.password_hash)) return null;
      return createSession(account.id, remember);
    },
    async pair(id: 'a' | 'b', remember: boolean) {
      return createSession(id, remember);
    },
    async session(digest: string) {
      const { rows } = await db.query<SessionRow>(`SELECT user_id AS id, expires_at AS "expiresAt", remembered
        FROM sessions WHERE digest = $1 AND expires_at > clock_timestamp()`, [digest]);
      return rows[0];
    },
    async renewSession(digest: string, trustLegacy = false) {
      // Only extend a live session. A delayed request cannot revive a revoked login.
      const { rows } = await db.query<SessionRow>(`UPDATE sessions SET remembered = true,
        expires_at = clock_timestamp() + $2 * interval '1 second'
        WHERE digest = $1 AND expires_at > clock_timestamp()
        AND (remembered IS TRUE OR (remembered IS NULL AND $3))
        RETURNING user_id AS id, expires_at AS "expiresAt", remembered`, [digest, REMEMBER_SECONDS, trustLegacy]);
      return rows[0] && { ...rows[0], maxAge: REMEMBER_SECONDS };
    },
    async revokeOthers(digest: string) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return null;
        const { rows } = await tx.query<{ digest: string }>(`DELETE FROM sessions
          WHERE user_id = $1 AND digest <> $2 RETURNING digest`, [id, digest]);
        return rows.map(row => row.digest);
      });
    },
    async signOut(digest: string) { await db.query('DELETE FROM sessions WHERE digest = $1', [digest]); },
    async saveLook(digest: string, look: Look) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return false;
        await tx.query('UPDATE participants SET appearance = $2::jsonb WHERE id = $1', [id, JSON.stringify(look)]);
        return true;
      });
    },
    async portraits(digest: string) {
      const { rows: [row] } = await db.query<{ portraits: Portraits | null }>(`SELECT p.portraits
        FROM sessions s JOIN participants p ON p.id = s.user_id
        WHERE s.digest = $1 AND s.expires_at > clock_timestamp()`, [digest]);
      return row ? row.portraits ?? {} : null;
    },
    async savePortrait(digest: string, role: PortraitId, photo: string | null) {
      return db.transaction(async tx => {
        const id = await lockSession(tx, digest);
        if (!id) return false;
        if (photo === null) {
          await tx.query(`UPDATE participants SET portraits = NULLIF(portraits - $2::text, '{}'::jsonb)
            WHERE id = $1`, [id, role]);
        } else {
          await tx.query(`UPDATE participants SET portraits = COALESCE(portraits, '{}'::jsonb) || jsonb_build_object($2::text, $3::text)
            WHERE id = $1`, [id, role, photo]);
        }
        return true;
      });
    },
    async room(id: string): Promise<Room> {
      const { rows: [settings] } = await db.query<{appearance: Look | null}>('SELECT appearance FROM participants WHERE id = $1', [id]);
      const { rows } = await db.query<{ id: string; name: string }>('SELECT id, name FROM participants');
      // Presence is not a database fact; the HTTP layer fills it in.
      return { me: rows.find(person => person.id === id)!, peer: rows.find(person => person.id !== id)!, peerOnline: false, ...(settings?.appearance ? {look: settings.appearance} : {}) };
    },
  };
}
