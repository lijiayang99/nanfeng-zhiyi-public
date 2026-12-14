import type { PGlite, Transaction } from '@electric-sql/pglite';
import {
  parseWallpaperChange, sameWallpaper, validWallpaperRecord, type WallpaperChange, type WallpaperRecord, type WallpaperView,
} from '../../../packages/contracts/wallpaper.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';

export const wallpaperSchema = `
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS wallpapers jsonb;
`;

// Always run with the existing album removal transaction, including older binaries.
export const wallpaperAlbumSchema = `
  CREATE OR REPLACE FUNCTION clear_removed_wallpaper() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    UPDATE room_sequence SET wallpapers=(
      SELECT jsonb_object_agg(key, CASE WHEN value->'value'->>'id'=OLD.id::text THEN
        jsonb_build_object('version', gen_random_uuid(), 'value', NULL) ELSE value END)
      FROM jsonb_each(wallpapers)
    ) WHERE room=1 AND EXISTS (
      SELECT 1 FROM jsonb_each(wallpapers) WHERE value->'value'->>'id'=OLD.id::text
    );
    RETURN NULL;
  END $$;
  CREATE OR REPLACE TRIGGER clear_removed_wallpaper AFTER UPDATE OF removed_at ON album_photos
    FOR EACH ROW WHEN (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL) EXECUTE FUNCTION clear_removed_wallpaper();
  CREATE OR REPLACE TRIGGER clear_deleted_wallpaper AFTER DELETE ON album_photos
    FOR EACH ROW EXECUTE FUNCTION clear_removed_wallpaper();`;

async function read(tx: Transaction): Promise<WallpaperRecord> {
  const { rows: [{ wallpapers }] } = await tx.query<{ wallpapers: unknown }>('SELECT wallpapers FROM room_sequence WHERE room=1');
  if (wallpapers === null) return { a: { version:null,value:null }, b:{version:null,value:null}, shared:{version:null,value:null} };
  if (!validWallpaperRecord(wallpapers)) throw new Error('Invalid wallpaper record');
  return wallpapers;
}

function project(record: WallpaperRecord, memberId: 'a' | 'b'): WallpaperView {
  return { memberId, shared:record.shared, personal:record[memberId] };
}

export function createWallpaper(db: PGlite) {
  async function activePhoto(id: string, query: Pick<Transaction, 'query'> = db) {
    const { rows: [photo] } = await query.query<{ storageKey: string; mime: string }>(`
      SELECT storage_key AS "storageKey",mime FROM album_photos
      WHERE id=$1 AND removed_at IS NULL AND storage_key IS NOT NULL`, [id]);
    return photo;
  }

  return {
    activeWallpaperPhoto: activePhoto,
    async wallpapers(digest: string, input?: WallpaperChange) {
      return db.transaction(async tx => {
        const member = await lockSession(tx,digest);
        if (member !== 'a' && member !== 'b') return 'unauthorized' as const;
        await lockRoom(tx);
        const record = await read(tx);
        if (!input) return { view:project(record,member), changed:false };
        const change = parseWallpaperChange(input);
        if (!change) return 'invalid_wallpaper' as const;
        const key = change.scope === 'personal' ? member : 'shared';
        const current = record[key];
        if (current.version === change.changeId && sameWallpaper(current.value,change.value))
          return { view:project(record,member), changed:false };
        if (current.version !== change.version || current.version === change.changeId) return 'wallpaper_conflict' as const;
        if (change.value?.kind === 'photo' && !await activePhoto(change.value.id,tx)) return 'wallpaper_photo_removed' as const;
        record[key] = { version:change.changeId, value:change.value };
        await tx.query('UPDATE room_sequence SET wallpapers=$1::jsonb WHERE room=1',[JSON.stringify(record)]);
        return { view:project(record,member), changed:true };
      });
    },
  };
}
