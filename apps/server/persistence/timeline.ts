import { memoryDay } from './memory-day.ts';
import type { PGlite } from '@electric-sql/pglite';
import type { Anniversary } from '../../../packages/contracts/anniversary.ts';
import { validMomentVersion, type MomentInput } from '../../../packages/contracts/moments.ts';
import type { DutyVersion } from '../duty.ts';
import { listMoments, removeMoment, saveMoment } from '../moments.ts';
import { lockSession } from './accounts.ts';
import { lockRoom } from './room.ts';
import { hasProtectedPerspectives } from './perspectives.ts';

export const timelineSchema = `
  CREATE TABLE IF NOT EXISTS anniversary (
    room integer PRIMARY KEY CHECK (room = 1),
    date text,
    revision integer NOT NULL DEFAULT 0
  );
  INSERT INTO anniversary (room) VALUES (1) ON CONFLICT DO NOTHING;`;

export function createTimeline(db: PGlite) {
  return {
    memoryDay: (id: string, revision: number) => memoryDay(db,id,revision),
    moments: () => listMoments(db),
    async changeMoment(digest: string, input: MomentInput | {remove: true; id: string; revision: number},
      cancelStale?: (versions: DutyVersion[]) => void, creationId?: string) {
      const result = await db.transaction(async tx => {
        if (!await lockSession(tx,digest)) return 'unauthorized';
        await lockRoom(tx);
        if (validMomentVersion(input.id, 1) && input.id && ('remove' in input || input.kind === 'day') && await hasProtectedPerspectives(tx, input.id))
          return 'perspectives_protected';
        if (creationId !== undefined) {
          if ('remove' in input || input.id !== undefined || !validMomentVersion(creationId,1)) return 'conflict';
          const used = await tx.query<{moment_id:string}>('SELECT moment_id FROM moment_creations WHERE id=$1',[creationId]);
          if (used.rows.length) {
            const items = await listMoments(tx);
            const item = items.find(record => record.id === used.rows[0].moment_id);
            if (!item || item.revision !== 1 || item.date !== input.date || item.title !== input.title ||
                item.body !== input.body || item.kind !== input.kind || item.shareAI !== input.shareAI ||
                JSON.stringify(item.sourceSeqs ?? []) !== JSON.stringify(input.sourceSeqs ?? []) ||
                JSON.stringify(item.albumPhotoIds ?? []) !== JSON.stringify(input.albumPhotoIds ?? [])) return 'conflict';
            return {items, versions: null};
          }
        }
        const ok = 'remove' in input ? await removeMoment(tx,input.id,input.revision) : await saveMoment(tx,input,creationId);
        if (!ok) return 'conflict';
        // Discard replies built from a changed or withdrawn memory.
        const { rows: versions } = await tx.query<DutyVersion>(`UPDATE duty_states SET duty_version=duty_version+1
          WHERE active RETURNING id,duty_version AS "dutyVersion"`);
        return { versions, items: await listMoments(tx) };
      });
      if (typeof result === 'string') return result;
      if (result.versions) cancelStale?.(result.versions);
      return result.items;
    },
    async anniversary() {
      return (await db.query<Anniversary>('SELECT date, revision FROM anniversary WHERE room = 1')).rows[0];
    },
    async changeAnniversary(digest: string, update: Anniversary) {
      return db.transaction(async tx => {
        if (!await lockSession(tx, digest)) return 'unauthorized' as const;
        const { rows } = await tx.query<Anniversary>(`UPDATE anniversary SET date = $1, revision = revision + 1
          WHERE room = 1 AND revision = $2 RETURNING date, revision`, [update.date, update.revision]);
        return rows.length ? rows[0] : 'conflict' as const;
      });
    },
  };
}
