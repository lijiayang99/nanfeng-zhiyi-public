import { PGlite } from '@electric-sql/pglite';
import {auditMedia} from './mediaIntegrity.ts';
import { exportRoom } from './snapshot.ts';
import { createPush } from './push.ts';
import type { Generate } from './lamp.ts';
import {createVideos} from './persistence/videos.ts';
import { schema } from './persistence/schema.ts';
import { createMail } from './persistence/mail.ts';
import { createAccounts } from './persistence/accounts.ts';
import { createAttachments } from './persistence/attachments.ts';
import { createIdeas } from './persistence/ideas.ts';
import { createTreasures } from './persistence/treasures.ts';
import { createMessages } from './persistence/messages.ts';
import { createTimeline } from './persistence/timeline.ts';
import { createDuty } from './persistence/duty.ts';
import { createCalls, recoverCalls } from './persistence/calls.ts';
import { createArchive } from './persistence/archive.ts';
import { createMessageContext } from './persistence/message-context.ts';
import { createPhotoSets } from './persistence/photoSets.ts';
import { createAlbum } from './persistence/album.ts';
import { createPerspectives } from './persistence/perspectives.ts';
import { createWishes } from './persistence/wishes.ts';
import { createToday } from './persistence/today.ts';
import { createWallpaper } from './persistence/wallpaper.ts';

export { schema };
export { tokenDigest } from './persistence/accounts.ts';
export type { HumanMessageInput, WriteResult } from './persistence/messages.ts';
export type { CallEventInput } from './persistence/calls.ts';

export async function openStore(path?: string, now: () => number = Date.now, generate?: Generate) {
  const db = new PGlite(path, process.env.NF_SMALL_DB === '1' ? { postgresqlconf: 'shared_buffers = 4MB' } : {});
  try { await db.exec(schema); await recoverCalls(db); }
  catch (error) { await db.close(); throw error; }

  return {
    ...createAccounts(db),
    ...createMail(db,now),
    ...createAttachments(db),
    ...createMessages(db, now),
    ...createVideos(db,now),
    ...createIdeas(db),
    ...createTreasures(db),
    ...createTimeline(db),
    ...createPerspectives(db),
    ...createWishes(db),
    ...createToday(db, now),
    ...createWallpaper(db),
    ...createDuty(db, now, generate),
    ...createCalls(db),
    ...createArchive(db),
    ...createMessageContext(db),
    ...createAlbum(db),
    ...createPhotoSets(db),
    push: createPush(db),
    cloud: !!generate,
    auditForCold: (media:string)=>auditMedia(db,media,now()),
    snapshot: (media: string, target: string) => exportRoom(db, media, target, now),
    close: () => db.close(),
  };
}
export type Store = Awaited<ReturnType<typeof openStore>>;
