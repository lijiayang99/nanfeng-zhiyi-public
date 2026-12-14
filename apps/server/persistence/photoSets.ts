import type {PGlite,Transaction} from '@electric-sql/pglite';
import {appliedChange,validPhotoSets,validSetChange,type PhotoSets,type SetChange} from '../../../packages/contracts/photoSets.ts';
import {lockSession} from './accounts.ts';
import {lockRoom} from './room.ts';

// The previous binary also exports the complete room_sequence row. Its own
// removal path must detach photo references without touching note protection.
export const photoSetsSchema=`
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS photo_sets jsonb;
  CREATE OR REPLACE FUNCTION detach_album_set_photo() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE current_sets jsonb; result jsonb := '[]'; entry jsonb; remaining jsonb; changed boolean := false;
  BEGIN
    SELECT photo_sets INTO current_sets FROM room_sequence WHERE room=1 FOR UPDATE;
    IF current_sets IS NULL THEN RETURN NEW; END IF;
    FOR entry IN SELECT value FROM jsonb_array_elements(current_sets->'items') LOOP
      IF (entry->'photoIds') ? OLD.id::text THEN
        remaining := (entry->'photoIds') - OLD.id::text;
        entry := entry || jsonb_build_object('photoIds',remaining);
        IF entry->>'coverId'=OLD.id::text THEN
          entry := entry || jsonb_build_object('coverId',remaining->>0);
        END IF;
        changed := true;
      END IF;
      result := result || jsonb_build_array(entry);
    END LOOP;
    IF changed THEN
      UPDATE room_sequence SET photo_sets=jsonb_build_object(
        'revision',(current_sets->>'revision')::bigint+1,'items',result) WHERE room=1;
    END IF;
    RETURN NEW;
  END; $$;
  CREATE OR REPLACE TRIGGER detach_album_set_photo AFTER UPDATE OF removed_at ON album_photos
    FOR EACH ROW WHEN (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL)
    EXECUTE FUNCTION detach_album_set_photo();`;

export async function activeSetPhotos(tx:Transaction,ids:string[]){
  if(!ids.length)return true;
  const {rows}=await tx.query('SELECT id FROM album_photos WHERE id=ANY($1::uuid[]) AND removed_at IS NULL AND storage_key IS NOT NULL',[ids]);
  return rows.length===new Set(ids).size;
}
async function read(tx:Transaction):Promise<PhotoSets>{
  const {rows:[row]}=await tx.query<{photo_sets:PhotoSets|null}>('SELECT photo_sets FROM room_sequence WHERE room=1');
  return row.photo_sets??{revision:0,items:[]};
}
export function createPhotoSets(db:PGlite){
  return {
    photoSets(digest:string){
      return db.transaction(async tx=>{
        if(!await lockSession(tx,digest))return 'unauthorized' as const;
        return read(tx);
      });
    },
    changePhotoSets(digest:string,change:SetChange){
      return db.transaction(async tx=>{
        if(!await lockSession(tx,digest))return 'unauthorized' as const;
        if(!validSetChange(change))return 'invalid' as const;
        await lockRoom(tx);
        const state=await read(tx);
        if(appliedChange(state,change))return {state,changed:false};
        if(state.revision!==change.revision)return 'conflict' as const;
        const id=change.action==='remove'?change.id:change.item.id;
        const index=state.items.findIndex(item=>item.id===id);
        if((index<0)!==(change.action==='create'))return 'conflict' as const;
        if(change.action==='remove')state.items.splice(index,1);
        else {
          if(!await activeSetPhotos(tx,change.item.photoIds))return 'conflict' as const;
          if(index<0)state.items.unshift(change.item);
          else state.items[index]=change.item;
        }
        state.revision++;
        if(!validPhotoSets(state))return 'conflict' as const;
        await tx.query('UPDATE room_sequence SET photo_sets=$1::jsonb WHERE room=1',[JSON.stringify(state)]);
        return {state,changed:true};
      });
    },
  };
}
