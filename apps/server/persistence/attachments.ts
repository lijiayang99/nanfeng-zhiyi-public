import type { PGlite, Transaction } from '@electric-sql/pglite';
import type { Attachment } from '../../../packages/contracts/chat.ts';

export const attachmentsSchema = `
  CREATE TABLE IF NOT EXISTS attachments (
    id uuid PRIMARY KEY,
    uploader_id text NOT NULL REFERENCES participants(id),
    kind text NOT NULL CHECK (kind IN ('image', 'audio')),
    mime text NOT NULL,
    bytes integer NOT NULL CHECK (bytes > 0),
    width integer CHECK (width IS NULL OR width > 0),
    height integer CHECK (height IS NULL OR height > 0),
    storage_key text NOT NULL UNIQUE,
    message_seq integer UNIQUE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );`;

type AttachmentRow = {
  id: string; uploader_id: string; kind: Attachment['kind']; mime: string; bytes: number;
  width: number | null; height: number | null; storage_key: string; message_seq: number | null;
};
function toAttachment(row: AttachmentRow): Attachment {
  return { id: row.id, kind: row.kind, mime: row.mime, bytes: row.bytes, width: row.width, height: row.height };
}

// Sending and recalling must update both sides of the link in the message transaction.
export async function lockUpload(tx: Transaction, id: string, user: string) {
  const { rows: [attachment] } = await tx.query<AttachmentRow>(
    'SELECT * FROM attachments WHERE id = $1 FOR UPDATE', [id]);
  return attachment && attachment.uploader_id === user && attachment.message_seq === null
    ? attachment.kind : null;
}

export async function bindUpload(tx: Transaction, id: string, seq: number) {
  await tx.query('UPDATE attachments SET message_seq = $1 WHERE id = $2', [seq, id]);
}

export async function removeUpload(tx: Transaction, id: string) {
  const { rows } = await tx.query<{ storage_key: string }>(
    'DELETE FROM attachments WHERE id=$1 RETURNING storage_key', [id]);
  return rows[0]?.storage_key ?? null;
}

export function createAttachments(db: PGlite) {
  return {
    async createAttachment(input: {
      uploaderId: string; kind: Attachment['kind']; mime: string; bytes: number;
      width: number | null; height: number | null; storageKey: string;
    }): Promise<Attachment & { storageKey: string }> {
      const id = crypto.randomUUID();
      const { rows: [row] } = await db.query<AttachmentRow>(`INSERT INTO attachments
        (id, uploader_id, kind, mime, bytes, width, height, storage_key)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [id, input.uploaderId, input.kind, input.mime, input.bytes, input.width, input.height, input.storageKey]);
      return { ...toAttachment(row), storageKey: row.storage_key };
    },
    async attachment(id: string, viewer: string): Promise<(Attachment & { storageKey: string; messageSeq: number | null }) | null> {
      const { rows: [row] } = await db.query<AttachmentRow>(`SELECT * FROM attachments
        WHERE id = $1 AND (uploader_id = $2 OR message_seq IS NOT NULL)`, [id, viewer]);
      return row ? { ...toAttachment(row), storageKey: row.storage_key, messageSeq: row.message_seq } : null;
    },
    // A single snapshot binds the current login and both sides of the
    // published attachment. Never load chat text or an unbound upload.
    async transcriptionSource(digest: string, member: string, seq: number) {
      const { rows: [row] } = await db.query<{
        id: string | null; storageKey: string; mime: string; bytes: number;
      }>(`SELECT a.id, a.storage_key AS "storageKey", a.mime, a.bytes
        FROM sessions s
        LEFT JOIN messages m ON m.seq=$3 AND NOT m.recalled AND m.origin='human' AND m.body_type='audio'
        LEFT JOIN attachments a ON a.id=m.attachment_id AND a.message_seq=m.seq
          AND a.uploader_id=m.speaker_id AND a.kind='audio'
        WHERE s.digest=$1 AND s.user_id=$2 AND s.expires_at > clock_timestamp()`, [digest, member, seq]);
      if (!row) return 'unauthorized' as const;
      return row.id ? row : null;
    },
    async deleteOrphans(cutoff: Date): Promise<string[]> {
      const { rows } = await db.query<{ storage_key: string }>(`DELETE FROM attachments
        WHERE message_seq IS NULL AND created_at < $1 RETURNING storage_key`, [cutoff]);
      return rows.map(row => row.storage_key);
    },
  };
}
