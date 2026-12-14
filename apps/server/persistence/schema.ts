import {videoSchema} from './videos.ts';
import { mailSchema } from './mail.ts';
import { accountsSchema } from './accounts.ts';
import { roomSchema } from './room.ts';
import { timelineSchema } from './timeline.ts';
import { attachmentsSchema } from './attachments.ts';
import { ideaSchema } from './ideas.ts';
import { treasureSchema } from './treasures.ts';
import { messagesSchema } from './messages.ts';
import { dutySchema } from './duty.ts';
import { momentsSchema } from '../moments.ts';
import { pushSchema } from '../push.ts';
import { callsSchema } from './calls.ts';
import { archiveSchema } from './archive.ts';
import { photoSetsSchema } from './photoSets.ts';
import { albumSchema } from './album.ts';
import { perspectivesSchema } from './perspectives.ts';
import { wishesSchema } from './wishes.ts';
import { todaySchema } from './today.ts';
import { wallpaperAlbumSchema, wallpaperSchema } from './wallpaper.ts';

// Keep the original DDL order, including legacy upgrades. Snapshot restore has
// its own dependency order in snapshot.ts. Tests check both against the live catalog.
export const dataModules = [
  { name: 'accounts', sql: accountsSchema + mailSchema, snapshot: ['participants', 'room_login'], omitFromSnapshot: ['sessions'] },
  { name: 'room', sql: roomSchema + todaySchema + wallpaperSchema, snapshot: ['room_sequence'] },
  { name: 'anniversary', sql: timelineSchema, snapshot: ['anniversary'] },
  { name: 'attachments', sql: attachmentsSchema, snapshot: ['attachments'] },
  { name: 'messages', sql: messagesSchema + ideaSchema + treasureSchema + videoSchema, snapshot: ['messages', 'favorites'], omitFromSnapshot: ['video_tickets','video_gc'] },
  { name: 'duty', sql: dutySchema, snapshot: ['duty_states'] },
  { name: 'moments', sql: '\n  ' + momentsSchema, snapshot: ['moments','moment_creations'] },
  { name: 'perspectives', sql: perspectivesSchema, snapshot: ['memory_perspectives'] },
  { name: 'wishes', sql: wishesSchema, snapshot: ['shared_wishes'] },
  { name: 'push', sql: '\n  ' + pushSchema, snapshot: [], omitFromSnapshot: ['push_identity', 'push_devices'] },
  { name: 'calls', sql: callsSchema, snapshot: ['calls'] },
  { name: 'archive', sql: archiveSchema, snapshot: ['archive_batches', 'archive_entries'] },
  { name: 'album', sql: albumSchema + photoSetsSchema + wallpaperAlbumSchema, snapshot: ['album_photos', 'moment_album_photos'] },
] satisfies { name: string; sql: string; snapshot: string[]; omitFromSnapshot?: string[] }[];

export const schema = dataModules.map(module => module.sql).join('') + '\n';
