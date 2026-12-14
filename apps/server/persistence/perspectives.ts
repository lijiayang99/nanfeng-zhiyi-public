import type { PGlite, Transaction } from '@electric-sql/pglite';
import { perspectiveAction, PERSPECTIVE_TEXT_LIMIT, type PerspectiveAction, type Perspectives, type PerspectiveSide } from '../../../packages/contracts/perspectives.ts';
import { validMomentVersion } from '../../../packages/contracts/moments.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

export const perspectivesSchema = `
  CREATE UNIQUE INDEX IF NOT EXISTS moments_perspective_kind ON moments(id, kind);
  CREATE TABLE IF NOT EXISTS memory_perspectives (
    moment_id uuid PRIMARY KEY REFERENCES moments(id) ON DELETE RESTRICT,
    protected_kind text CHECK (protected_kind IS NULL OR protected_kind = 'memory'),
    a_body text CHECK (a_body IS NULL OR length(btrim(a_body)) BETWEEN 1 AND ${PERSPECTIVE_TEXT_LIMIT}),
    b_body text CHECK (b_body IS NULL OR length(btrim(b_body)) BETWEEN 1 AND ${PERSPECTIVE_TEXT_LIMIT}),
    a_revision integer NOT NULL CHECK (a_revision >= 0),
    b_revision integer NOT NULL CHECK (b_revision >= 0),
    revealed boolean NOT NULL,
    CONSTRAINT perspectives_keep_memory FOREIGN KEY (moment_id, protected_kind)
      REFERENCES moments(id, kind) ON UPDATE RESTRICT ON DELETE RESTRICT,
    CHECK ((protected_kind IS NOT NULL) = (a_body IS NOT NULL OR b_body IS NOT NULL)),
    CHECK (revealed OR a_body IS NULL OR b_body IS NULL),
    CHECK (a_body IS NULL OR a_revision > 0),
    CHECK (b_body IS NULL OR b_revision > 0),
    CHECK (NOT revealed OR (a_revision > 0 AND b_revision > 0))
  );
  -- Older exporters already include all columns of room_sequence, even
  -- though their table allowlist does not know about memory_perspectives.
  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='room_sequence'::regclass
      AND attname='memory_perspective_count' AND NOT attisdropped) THEN
      ALTER TABLE room_sequence ADD COLUMN memory_perspective_count integer NOT NULL DEFAULT 0
        CHECK (memory_perspective_count >= 0);
      UPDATE room_sequence SET memory_perspective_count=(SELECT count(*) FROM memory_perspectives) WHERE room=1;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM room_sequence WHERE room=1 AND
      memory_perspective_count=(SELECT count(*) FROM memory_perspectives)) THEN
      RAISE EXCEPTION 'Perspective count mismatch';
    END IF;
  END $$;
  CREATE OR REPLACE FUNCTION maintain_memory_perspective_count() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE room_sequence SET memory_perspective_count=memory_perspective_count+
      CASE WHEN TG_OP='INSERT' THEN 1 ELSE -1 END WHERE room=1;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing perspective count row'; END IF;
    RETURN NULL;
  END $$;
  CREATE OR REPLACE TRIGGER maintain_memory_perspective_count AFTER INSERT OR DELETE ON memory_perspectives
    FOR EACH ROW EXECUTE FUNCTION maintain_memory_perspective_count();
  CREATE OR REPLACE FUNCTION clear_empty_memory_perspective() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM memory_perspectives WHERE moment_id=OLD.id AND protected_kind IS NULL;
    RETURN OLD;
  END $$;
  CREATE OR REPLACE TRIGGER clear_empty_memory_perspective BEFORE DELETE ON moments FOR EACH ROW
    EXECUTE FUNCTION clear_empty_memory_perspective();`;

type Member = 'a' | 'b';
type Row = {
  a_body: string | null; b_body: string | null;
  a_revision: number; b_revision: number; revealed: boolean;
};

async function read(tx: Transaction, id: string) {
  const { rows: [row] } = await tx.query<Row>(`SELECT p.a_body,p.b_body,
    coalesce(p.a_revision,0) AS a_revision,coalesce(p.b_revision,0) AS b_revision,coalesce(p.revealed,false) AS revealed
    FROM moments m LEFT JOIN memory_perspectives p ON p.moment_id=m.id WHERE m.id=$1 AND m.kind='memory'`, [id]);
  return row;
}

function project(row: Row, member: Member): Perspectives {
  const peer = member === 'a' ? 'b' : 'a';
  const side = (body: string | null, show: boolean): PerspectiveSide => body === null
    ? { status: row.revealed ? 'cleared' : 'empty' }
    : show ? { status: 'sealed', text: body } : { status: 'sealed' };
  return {
    revision: row[`${member}_revision`], revealed: row.revealed,
    mine: side(row[`${member}_body`], true), theirs: side(row[`${peer}_body`], row.revealed),
  };
}

export async function hasProtectedPerspectives(tx: Transaction, id: string) {
  const result = await tx.query('SELECT 1 FROM memory_perspectives WHERE moment_id=$1 AND protected_kind IS NOT NULL', [id]);
  return result.rows.length > 0;
}

export function createPerspectives(db: PGlite) {
  return {
    async perspectives(digest: string, id: string) {
      if (!validMomentVersion(id, 1)) return 'missing' as const;
      return db.transaction(async tx => {
        const member = await lockSession(tx, digest);
        if (member !== 'a' && member !== 'b') return 'unauthorized' as const;
        const row = await read(tx, id);
        return row ? project(row, member) : 'missing' as const;
      });
    },
    async changePerspective(digest: string, id: string, change: PerspectiveAction) {
      if (!validMomentVersion(id, 1)) return 'missing' as const;
      const input = perspectiveAction(change);
      if (!input) return 'conflict' as const;
      return db.transaction(async tx => {
        const member = await lockSession(tx, digest);
        if (member !== 'a' && member !== 'b') return 'unauthorized' as const;
        await lockRoom(tx);
        const row = await read(tx, id);
        if (!row) return 'missing' as const;
        const revision = `${member}_revision` as const;
        const body = `${member}_body` as const;
        if (row[revision] !== input.revision) return 'conflict' as const;
        if (input.action === 'seal') {
          if (row.revealed || row[body] !== null) return 'conflict' as const;
          row[body] = input.text;
          row.revealed = row.a_body !== null && row.b_body !== null;
        } else {
          if (row[body] === null || row.revealed !== (input.action === 'clear')) return 'conflict' as const;
          row[body] = null;
        }
        row[revision]++;
        await tx.query(`INSERT INTO memory_perspectives(moment_id, protected_kind, a_body, b_body, a_revision, b_revision, revealed)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(moment_id) DO UPDATE SET
          protected_kind=excluded.protected_kind,a_body=excluded.a_body,b_body=excluded.b_body,
          a_revision=excluded.a_revision,b_revision=excluded.b_revision,revealed=excluded.revealed`,
        [id, row.a_body !== null || row.b_body !== null ? 'memory' : null, row.a_body, row.b_body, row.a_revision, row.b_revision, row.revealed]);
        return project(row, member);
      });
    },
  };
}
