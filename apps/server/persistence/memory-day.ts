import type { PGlite } from '@electric-sql/pglite';
import type { MemoryDay } from '../../../packages/contracts/moments.ts';

// Both participants see the same calendar day even if a device changes time zone.
// Do not persist a second copy of chat, or include any of this view in AI context.
export async function memoryDay(db: PGlite, id: string, revision: number) {
  const result = await db.query<MemoryDay>(`
    SELECT min(m.seq) AS "firstMessage",
           min(m.seq) FILTER (WHERE m.body_type='image' AND a.kind='image') AS "firstPhoto"
    FROM moments d
    LEFT JOIN messages m ON NOT m.recalled AND m.body_type <> 'call'
      AND m.created_at >= (d.date::timestamp AT TIME ZONE INTERVAL '+08:00')
      AND m.created_at < ((d.date + 1)::timestamp AT TIME ZONE INTERVAL '+08:00')
    LEFT JOIN attachments a ON a.id=m.attachment_id AND a.message_seq=m.seq
    WHERE d.id=$1 AND d.revision=$2 AND d.kind='memory' GROUP BY d.id`, [id, revision]);
  return result.rows[0] ?? null;
}
