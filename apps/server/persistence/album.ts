import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  ALBUM_NOTE_LIMIT, MAX_MOMENT_SOURCES, parseAlbumNote, validAlbumRemoval, type AlbumRemovalConfirmation,
  type AlbumBack, type AlbumCursor, type AlbumNote, type AlbumOrder, type AlbumOrderChange, type AlbumPage, type AlbumPhoto,
} from '../../../packages/contracts/album.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

export const albumSchema = `
  CREATE TABLE IF NOT EXISTS album_photos (
    id uuid PRIMARY KEY,
    uploader_id text NOT NULL REFERENCES participants(id),
    digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
    mime text NOT NULL CHECK (mime IN ('image/jpeg', 'image/png')),
    bytes integer NOT NULL CHECK (bytes > 0),
    width integer NOT NULL CHECK (width BETWEEN 1 AND 2048),
    height integer NOT NULL CHECK (height BETWEEN 1 AND 2048),
    storage_key text UNIQUE,
    created_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
    removed_at timestamptz,
    CHECK (removed_at IS NOT NULL OR storage_key IS NOT NULL)
  );
  -- NULL photos (including new uploads) precede the manual order, newest first.
  ALTER TABLE album_photos ADD COLUMN IF NOT EXISTS shared_position integer CHECK (shared_position > 0);
  CREATE INDEX IF NOT EXISTS album_shared ON album_photos
    (coalesce(shared_position,0), created_at DESC, id DESC) WHERE removed_at IS NULL;
  -- Membership can change even while an older program is serving this database.
  CREATE OR REPLACE FUNCTION album_membership_changed() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE room_sequence SET album_order_version=gen_random_uuid() WHERE room=1;
    IF NEW.removed_at IS NOT NULL THEN NEW.shared_position := NULL; END IF;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER album_membership BEFORE INSERT OR UPDATE OF removed_at ON album_photos
    FOR EACH ROW EXECUTE FUNCTION album_membership_changed();
  -- Keep columns nullable so pre-note JSON snapshots restore into this schema.
  ALTER TABLE album_photos
    ADD COLUMN IF NOT EXISTS note_a text CHECK (length(note_a) <= ${ALBUM_NOTE_LIMIT}),
    ADD COLUMN IF NOT EXISTS note_b text CHECK (length(note_b) <= ${ALBUM_NOTE_LIMIT}),
    ADD COLUMN IF NOT EXISTS note_revision_a integer CHECK (note_revision_a >= 0),
    ADD COLUMN IF NOT EXISTS note_revision_b integer CHECK (note_revision_b >= 0);
  -- Old clients cannot confirm a destructive removal. Reject old binaries
  -- that only set removed_at, even when a story retains the image.
  CREATE OR REPLACE FUNCTION clear_album_notes() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.note_a IS NOT NULL OR NEW.note_b IS NOT NULL THEN
      RAISE EXCEPTION 'notes_confirmation_required' USING ERRCODE='23514';
    END IF;
    NEW.note_revision_a := NULL;
    NEW.note_revision_b := NULL;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER clear_removed_album_notes BEFORE UPDATE OF removed_at ON album_photos
    FOR EACH ROW WHEN (NEW.removed_at IS NOT NULL) EXECUTE FUNCTION clear_album_notes();
  CREATE INDEX IF NOT EXISTS album_date ON album_photos(created_at DESC, id DESC) WHERE removed_at IS NULL;
  CREATE TABLE IF NOT EXISTS moment_album_photos (
    moment_id uuid NOT NULL REFERENCES moments(id) ON DELETE CASCADE,
    photo_id uuid NOT NULL REFERENCES album_photos(id),
    position integer NOT NULL CHECK (position BETWEEN 1 AND ${MAX_MOMENT_SOURCES}),
    PRIMARY KEY (moment_id, photo_id),
    UNIQUE (moment_id, position)
  );
  CREATE INDEX IF NOT EXISTS album_photo_references ON moment_album_photos(photo_id);
  CREATE OR REPLACE FUNCTION clear_nonmemory_album_photos() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    DELETE FROM moment_album_photos WHERE moment_id=NEW.id;
    RETURN NEW;
  END;
  $$;
  CREATE OR REPLACE TRIGGER clear_nonmemory_album_photos AFTER UPDATE OF kind ON moments FOR EACH ROW
    WHEN (OLD.kind IS DISTINCT FROM NEW.kind AND NEW.kind='day') EXECUTE FUNCTION clear_nonmemory_album_photos();
`;

type AlbumRow = {
  id: string; uploader_id: AlbumPhoto['uploaderId']; created_at: Date; width: number; height: number;
};
type UploadRow = AlbumRow & { digest: string; removed_at: Date | null };
const photoFields = 'id,uploader_id,created_at,width,height';
function publicPhoto(row: AlbumRow): AlbumPhoto {
  return { id: row.id, uploaderId: row.uploader_id, createdAt: row.created_at.toISOString(),
    width: row.width, height: row.height };
}
function replayUpload(row: UploadRow, uploader: string, digest: string) {
  if (row.uploader_id !== uploader || row.digest !== digest || row.removed_at) return { kind: 'conflict' } as const;
  return { kind: 'existing', photo: publicPhoto(row) } as const;
}

const sharedOrder = 'coalesce(shared_position,0), created_at DESC, id DESC';
async function orderState(tx: Transaction): Promise<AlbumOrder> {
  const {rows:[state]} = await tx.query<AlbumOrder>(`SELECT album_order_version AS "orderVersion",
    EXISTS(SELECT 1 FROM album_photos WHERE removed_at IS NULL AND shared_position IS NOT NULL) AS "customOrder"
    FROM room_sequence WHERE room=1`);
  return state;
}

// The destination is the target's index before the move, including moves down.
async function movePhoto(tx: Transaction, id: string, targetId: string) {
  const result = await tx.query(`WITH ordered AS (
    SELECT id, row_number() OVER (ORDER BY ${sharedOrder}) AS pos FROM album_photos WHERE removed_at IS NULL
  ), move AS (
    SELECT src.pos AS start_pos, dst.pos AS end_pos FROM ordered src, ordered dst
    WHERE src.id=$1 AND dst.id=$2 AND src.id<>dst.id
  ), positions AS (
    SELECT id, CASE
      WHEN pos=start_pos THEN end_pos
      WHEN pos BETWEEN start_pos AND end_pos THEN pos-1
      WHEN pos BETWEEN end_pos AND start_pos THEN pos+1
      ELSE pos END AS next_pos
    FROM ordered CROSS JOIN move
  )
  UPDATE album_photos p SET shared_position=s.next_pos FROM positions s
  WHERE s.id=p.id AND p.shared_position IS DISTINCT FROM s.next_pos`, [id,targetId]);
  return !!result.affectedRows;
}

async function readAlbumBack(db: Pick<Transaction, 'query'>, id: string): Promise<AlbumBack | undefined> {
  const {rows:[row]} = await db.query<AlbumRow & Pick<AlbumBack, 'notes' | 'stories'>>(`
    SELECT ${photoFields},
      json_build_object(
        'a', json_build_object('text',coalesce(note_a,''),'revision',coalesce(note_revision_a,0)),
        'b', json_build_object('text',coalesce(note_b,''),'revision',coalesce(note_revision_b,0))
      ) AS notes,
      coalesce((SELECT json_agg(json_build_object(
        'id',m.id,'date',to_char(m.date,'YYYY-MM-DD'),'title',m.title,'revision',m.revision
      ) ORDER BY m.date DESC,m.slot DESC)
        FROM moment_album_photos l JOIN moments m ON m.id=l.moment_id
        WHERE l.photo_id=p.id AND m.kind='memory'), '[]'::json) AS stories
    FROM album_photos p WHERE id=$1 AND removed_at IS NULL`, [id]);
  if (row) return {photo:publicPhoto(row), notes:row.notes, stories:row.stories};
}

// No persisted token. Another session, even for the same member, must confirm again.
function removalProof(digest:string, id:string, a:number, b:number) {
  return createHmac('sha256',digest).update(`nf/album-remove/v1/${id}/${a}/${b}`).digest('hex');
}

export function createAlbum(db: PGlite) {
  return {
    albumBack: (id: string) => readAlbumBack(db, id),
    async changeAlbumNote(digest: string, id: string, input: AlbumNote) {
      return db.transaction(async tx => {
        const owner = await lockSession(tx, digest);
        if (owner !== 'a' && owner !== 'b') return 'unauthorized' as const;
        const note = parseAlbumNote(input);
        if (!note) return 'invalid_note' as const;
        await lockRoom(tx);
        const back = await readAlbumBack(tx, id);
        if (!back) return 'not_found' as const;
        const current = back.notes[owner];
        // A retry may acknowledge the immediately preceding write, never an older draft.
        if (current.text === note.text &&
            (current.revision === note.revision || current.revision === note.revision + 1)) {
          return {back, changed:false};
        }
        if (current.revision !== note.revision || note.revision === 2147483647) return 'conflict' as const;
        await tx.query(`UPDATE album_photos SET note_${owner}=NULLIF($2,''), note_revision_${owner}=$3
          WHERE id=$1 AND removed_at IS NULL`, [id, note.text, note.revision + 1]);
        back.notes[owner] = {text:note.text, revision:note.revision + 1};
        return {back, changed:true};
      });
    },
    async albumPage(before?: AlbumCursor, uploader?: AlbumPhoto['uploaderId']): Promise<AlbumPage> {
      const {rows} = await db.query<AlbumRow>(`SELECT ${photoFields} FROM album_photos
        WHERE removed_at IS NULL AND ($1::text IS NULL OR uploader_id=$1)
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC,id DESC LIMIT 51`, [uploader ?? null, before?.createdAt ?? null, before?.id ?? null]);
      return { photos: rows.slice(0, 50).map(publicPhoto), more: rows.length > 50 };
    },
    async sharedAlbumPage(before?: AlbumCursor, uploader?: AlbumPhoto['uploaderId'], version?: string) {
      return db.transaction(async tx => {
        const state = await orderState(tx);
        if ((version || before) && state.orderVersion !== version) return 'conflict' as const;
        let position = 0;
        if (before) {
          const {rows:[anchor]} = await tx.query<{position:number}>(`SELECT coalesce(shared_position,0) AS position
            FROM album_photos WHERE id=$1 AND created_at=$2 AND removed_at IS NULL
              AND ($3::text IS NULL OR uploader_id=$3)`, [before.id,before.createdAt,uploader ?? null]);
          if (!anchor) return 'conflict' as const;
          position = anchor.position;
        }
        const {rows} = await tx.query<AlbumRow>(`SELECT ${photoFields} FROM album_photos
          WHERE removed_at IS NULL AND ($1::text IS NULL OR uploader_id=$1)
            AND ($2::timestamptz IS NULL OR coalesce(shared_position,0)>$4
              OR (coalesce(shared_position,0)=$4 AND (created_at,id)<($2::timestamptz,$3::uuid)))
          ORDER BY ${sharedOrder} LIMIT 51`, [uploader ?? null,before?.createdAt ?? null,before?.id ?? null,position]);
        return { ...state, photos: rows.slice(0,50).map(publicPhoto), more: rows.length>50 };
      });
    },
    async changeAlbumOrder(digest: string, change: AlbumOrderChange) {
      return db.transaction(async tx => {
        if (!await lockSession(tx,digest)) return 'unauthorized' as const;
        await lockRoom(tx);
        const state=await orderState(tx);
        if (state.orderVersion!==change.orderVersion) return 'conflict' as const;
        if ('reset' in change) {
          if (!state.customOrder) return { state, changed:false };
          await tx.query('UPDATE album_photos SET shared_position=NULL WHERE removed_at IS NULL AND shared_position IS NOT NULL');
        } else if (!await movePhoto(tx,change.id,change.targetId)) return 'conflict' as const;
        await tx.query('UPDATE room_sequence SET album_order_version=gen_random_uuid() WHERE room=1');
        return { state:await orderState(tx), changed:true };
      });
    },
    async replayAlbumUpload(id: string, uploader: string, digest: string) {
      const {rows:[row]} = await db.query<UploadRow>(
        `SELECT ${photoFields},digest,removed_at FROM album_photos WHERE id=$1`, [id]);
      return row ? replayUpload(row, uploader, digest) : null;
    },
    async createAlbumPhoto(session: string, input: {
      id: string; digest: string; mime: string; bytes: number; width: number; height: number; storageKey: string;
    }) {
      return db.transaction(async tx => {
        const uploader = await lockSession(tx, session);
        if (!uploader) return { kind: 'unauthorized' } as const;
        await lockRoom(tx);
        const {rows:[previous]} = await tx.query<UploadRow>(
          `SELECT ${photoFields},digest,removed_at FROM album_photos WHERE id=$1`, [input.id]);
        if (previous) return replayUpload(previous, uploader, input.digest);
        const {rows:[created]} = await tx.query<AlbumRow>(`INSERT INTO album_photos
          (id,uploader_id,digest,mime,bytes,width,height,storage_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          RETURNING ${photoFields}`, [input.id,uploader,input.digest,input.mime,input.bytes,input.width,input.height,input.storageKey]);
        return { kind: 'inserted', photo: publicPhoto(created) } as const;
      });
    },
    async activeAlbumIds(ids: string[]) {
      // Saved stories may still display a removed image. Only active photos can be newly linked.
      const {rows} = await db.query<{id:string}>(
        'SELECT id FROM album_photos WHERE id=ANY($1::uuid[]) AND removed_at IS NULL',[ids]);
      const active = new Set(rows.map(row => row.id));
      return ids.filter(id => active.has(id));
    },
    async albumImage(id: string) {
      const {rows:[photo]} = await db.query<{storageKey: string; mime: string}>(`
        SELECT storage_key AS "storageKey",mime FROM album_photos p
        WHERE id=$1 AND storage_key IS NOT NULL AND (removed_at IS NULL OR
          EXISTS(SELECT 1 FROM moment_album_photos WHERE photo_id=p.id))`, [id]);
      return photo;
    },
    async removeAlbumPhoto(digest: string, id: string, confirmation?: AlbumRemovalConfirmation) {
      return db.transaction(async tx => {
        if (!await lockSession(tx, digest)) return 'unauthorized';
        if (confirmation !== undefined) {
          if (!validAlbumRemoval(confirmation)) return 'notes_changed';
          const proof = removalProof(digest,id,confirmation.revisionA,confirmation.revisionB);
          if (!timingSafeEqual(Buffer.from(proof),Buffer.from(confirmation.proof))) return 'notes_changed';
        }
        await lockRoom(tx);
        const {rows:[photo]} = await tx.query<{
          removed_at:Date | null; annotated:boolean; a:number; b:number;
        }>(`SELECT removed_at, (note_a IS NOT NULL OR note_b IS NOT NULL) AS annotated,
            coalesce(note_revision_a,0) AS a, coalesce(note_revision_b,0) AS b
          FROM album_photos WHERE id=$1 FOR UPDATE`, [id]);
        if (!photo) return 'not_found';
        if (photo.removed_at) return 'existing';
        // Check both revisions even if a writer has since cleared the final note.
        if (confirmation && (photo.a !== confirmation.revisionA || photo.b !== confirmation.revisionB))
          return 'notes_changed';
        if (photo.annotated && !confirmation) return {confirmation:{
          revisionA:photo.a, revisionB:photo.b, proof:removalProof(digest,id,photo.a,photo.b),
        }};
        await tx.query(`UPDATE album_photos SET removed_at=clock_timestamp(), note_a=NULL, note_b=NULL
          WHERE id=$1`, [id]);
        return 'removed';
      });
    },
    async albumFilesToSweep(cutoff: Date) {
      const {rows} = await db.query<{key: string}>(`
        SELECT storage_key AS key FROM album_photos p WHERE removed_at < $1 AND storage_key IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM moment_album_photos WHERE photo_id=p.id)
        ORDER BY removed_at,id LIMIT 128`, [cutoff]);
      return rows.map(row => row.key);
    },
    async clearSweptAlbumFile(key: string) {
      await db.query(`UPDATE album_photos p SET storage_key=NULL WHERE storage_key=$1 AND removed_at IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM moment_album_photos WHERE photo_id=p.id)`, [key]);
    },
  };
}
