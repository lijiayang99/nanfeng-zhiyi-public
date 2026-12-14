import type { Transaction } from '@electric-sql/pglite';

export const roomSchema = `
  CREATE TABLE IF NOT EXISTS room_sequence (
    room integer PRIMARY KEY CHECK (room = 1),
    seq integer NOT NULL
  );
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS lamp_paused boolean NOT NULL DEFAULT false;
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS pause_revision integer NOT NULL DEFAULT 0;
  ALTER TABLE room_sequence ADD COLUMN IF NOT EXISTS album_order_version uuid NOT NULL DEFAULT gen_random_uuid();
  INSERT INTO room_sequence(room,seq) VALUES (1, 0) ON CONFLICT DO NOTHING;`;

export async function lockRoom(tx: Transaction) {
  await tx.query('SELECT seq FROM room_sequence WHERE room = 1 FOR UPDATE');
}
export async function nextSeq(tx: Transaction) {
  const { rows } = await tx.query<{ seq: number }>('UPDATE room_sequence SET seq = seq + 1 WHERE room = 1 RETURNING seq');
  return rows[0].seq;
}
