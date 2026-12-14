import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { MediaStore } from '../apps/server/media.ts';
import { createAccounts, tokenDigest } from '../apps/server/persistence/accounts.ts';
import { createAttachments } from '../apps/server/persistence/attachments.ts';
import { createMessages } from '../apps/server/persistence/messages.ts';
import { schema } from '../apps/server/store.ts';
import { auditMedia, auditOfflineCopy } from '../scripts/media-audit.ts';

async function fileDigests(root: string) {
  const entries = (await readdir(root, {recursive: true, withFileTypes: true}))
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort();
  return Promise.all(entries.map(async path => [path, createHash('sha256').update(await readFile(path)).digest('hex')]));
}

test('媒体扫描计数覆盖上传、错绑定与撤回的断点，原件及 SQL 留在原处', async t => {
  const root = await mkdtemp(join(tmpdir(), 'nf-media-audit-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const media = new MediaStore(join(root, 'media'));
  await media.init();
  const dbPath = join(root, 'db');
  const db = await PGlite.create(dbPath);
  const now = Date.now();
  let orphanAfterRecall = '';
  let cleanKey = '';
  try {
    await db.exec(schema);
    const accounts = createAccounts(db);
    const attachments = createAttachments(db);
    const messages = createMessages(db, () => now);
    await accounts.seedDemo();
    const user = tokenDigest((await accounts.pair('a', true)).token);
    async function upload() {
      const storageKey = await media.save(Buffer.from('synthetic'), 'jpg');
      return attachments.createAttachment({ uploaderId: 'a', kind: 'image', mime: 'image/jpeg',
        bytes: 9, width: 1, height: 1, storageKey });
    }
    async function send(attachmentId: string | null) {
      const result = await messages.write(user, randomUUID(), attachmentId === null
        ? { attachmentId, text: '合成' }
        : { attachmentId, text: null });
      assert.ok('kind' in result && result.kind === 'inserted');
      return result.message.seq;
    }

    const clean = await upload();
    cleanKey = clean.storageKey;
    const cleanSeq = await send(clean.id);
    const pending = await upload();
    assert.deepEqual(await auditMedia(db, media.root, now), {
      attachment_rows: 2, regular_media_files: 2, message_reference_errors: 0,
      attachment_reference_errors: 0, expired_uploads: 0, missing_files: 0, wrong_size_files: 0,
      invalid_storage_keys: 0, nonregular_references: 0, orphan_files: 0, unexpected_entries: 0,
    });

    // Interrupt upload after disk write, then age an unbound attachment beyond the sweep cutoff.
    await media.save(Buffer.from('before DB insert'), 'jpg');
    await db.query('UPDATE attachments SET created_at = $1 WHERE id = $2',
      [new Date(now - 3600_001), pending.id]);
    const exactlyAtCutoff = await upload();
    await db.query('UPDATE attachments SET created_at = $1 WHERE id = $2',
      [new Date(now - 3600_000), exactlyAtCutoff.id]);

    const missing = await upload();
    await send(missing.id);
    await unlink(join(media.root, missing.storageKey));
    const badSize = await upload();
    await send(badSize.id);
    await writeFile(join(media.root, badSize.storageKey), 'short');

    const badFile = await upload();
    await unlink(join(media.root, badFile.storageKey));
    await symlink(join(media.root, clean.storageKey), join(media.root, badFile.storageKey));
    const invalid = await upload();
    await unlink(join(media.root, invalid.storageKey));
    await db.query('UPDATE attachments SET storage_key = $1 WHERE id = $2', ['../db/PG_VERSION', invalid.id]);

    // Corrupt only the attachment half of the reference.
    const textSeq = await send(null);
    await db.query('UPDATE attachments SET message_seq = $1 WHERE id = $2', [textSeq, clean.id]);
    const unboundButReferenced = await upload();
    await send(unboundButReferenced.id);
    await db.query('UPDATE attachments SET message_seq = NULL WHERE id = $1', [unboundButReferenced.id]);

    const recalled = await upload();
    const recalledSeq = await send(recalled.id);
    assert.deepEqual(await messages.recall(user, recalledSeq), { changed: true, key: recalled.storageKey });
    orphanAfterRecall = recalled.storageKey; // Simulate interruption before the route deletes the file.

    const counts = await auditMedia(db, media.root, now);
    assert.deepEqual(counts, {
      attachment_rows: 8, regular_media_files: 7, message_reference_errors: 2,
      attachment_reference_errors: 1, expired_uploads: 1, missing_files: 1, wrong_size_files: 1,
      invalid_storage_keys: 1, nonregular_references: 1, orphan_files: 2, unexpected_entries: 1,
    });
    assert.equal((await db.query('SELECT seq FROM messages WHERE seq = $1 AND recalled', [recalledSeq])).rows.length, 1);
    assert.equal((await db.query('SELECT attachment_id FROM messages WHERE seq = $1', [cleanSeq])).rows.length, 1);
    assert.equal((await readFile(join(media.root, orphanAfterRecall))).toString(), 'synthetic');
    await media.remove(orphanAfterRecall);
    assert.equal((await auditMedia(db, media.root, now)).orphan_files, 1);
  } finally {
    await db.close();
  }

  const before = await fileDigests(root);
  const counts = await auditOfflineCopy(root);
  const output = JSON.stringify(counts);
  assert.equal(counts.orphan_files, 1);
  assert.equal(counts.wrong_size_files, 1);
  for (const privateValue of [root, cleanKey, orphanAfterRecall, 'PG_VERSION', '合成', 'synthetic']) {
    assert.ok(!output.includes(privateValue));
  }
  assert.deepEqual(await fileDigests(root), before);
});

test('没有离线副本时失败，不创建数据', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nf-media-empty-'));
  try {
    await assert.rejects(auditOfflineCopy(root));
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
