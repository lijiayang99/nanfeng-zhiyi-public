import { PGlite } from '@electric-sql/pglite';
import { constants } from 'node:fs';
import { cp, lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditMedia } from '../apps/server/mediaIntegrity.ts';
export { auditMedia };

// PGlite can write while opening and closing a physical database, even for
// read-only SQL. Only open a private working clone of the offline DB.
export async function auditOfflineCopy(source: string) {
  const original = join(source, 'db');
  if (!(await lstat(source)).isDirectory() || !(await lstat(original)).isDirectory()
      || !(await lstat(join(original, 'PG_VERSION'))).isFile()) throw new Error('offline database required');
  const stage = await mkdtemp(join(tmpdir(), 'nf-media-audit-'));
  try {
    const database = join(stage, 'db');
    await cp(original, database, {
      recursive: true, mode: constants.COPYFILE_FICLONE,
      filter: async path => {
        const entry = await lstat(path);
        if (!entry.isDirectory() && !entry.isFile()) throw new Error('unsupported database entry');
        return true;
      },
    });
    const db = await PGlite.create(database);
    try { return await auditMedia(db, join(source, 'media')); }
    finally { await db.close(); }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [option, source, ...rest] = process.argv.slice(2);
  if (option !== '--offline-copy' || !source || rest.length) {
    console.error('Usage: node scripts/media-audit.ts --offline-copy DIR');
    process.exitCode = 2;
  } else {
    try {
      const report = await auditOfflineCopy(source);
      console.log(JSON.stringify(report));
      const { attachment_rows, regular_media_files, pending_video_files, ...issues } = report;
      if (Object.values(issues).some(count => count > 0)) process.exitCode = 1;
    } catch {
      console.error('Media check could not complete.');
      process.exitCode = 2;
    }
  }
}
