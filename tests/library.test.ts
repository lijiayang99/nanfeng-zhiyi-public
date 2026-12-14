import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { advanceCursor, mergeMessages, type Message, type MessagePage } from '../packages/contracts/chat.ts';
import { boot } from './helpers.ts';

test('history filters combine UTC+8 dates, minute windows, member, type, and literal keywords', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const [a, b] = await Promise.all(app.accounts.map(account => app.login(account)));
  await app.restart({ beforeOpen: async () => {
    const db = new PGlite(app.dbPath);
    try {
      await db.exec(`
        INSERT INTO messages(seq,speaker_id,client_message_id,origin,body_type,body,created_at,recalled)
        SELECT seq,speaker_id,gen_random_uuid(),'human',body_type,body,stamp::timestamptz,recalled
        FROM (VALUES
          (1,'a','text','青山%_ X','2024-02-28T15:59:59.999Z',false),
          (2,'a','text','青山%_ X','2024-02-28T16:00:00.000Z',false),
          (3,'b','text','青山%_ X','2024-02-29T15:59:59.999Z',false),
          (4,'a','text','青山%_ X','2024-02-29T16:00:00.000Z',false),
          (5,'b','call','{"outcome":"missed"}','2024-02-28T16:03:59.999Z',false),
          (6,'a','text','青山XY','2024-02-28T16:00:59.999Z',false),
          (7,'a','text','消息已撤回','2024-02-28T16:00:59.999Z',true)
        ) AS data(seq,speaker_id,body_type,body,stamp,recalled);
        INSERT INTO attachments(id,uploader_id,kind,mime,bytes,width,height,storage_key,message_seq)
        SELECT gen_random_uuid(), speaker, 'image', 'image/webp', 20, 2, 2, lpad(seq::text, 48, '0') || '.webp', seq
        FROM (VALUES (8,'a'),(9,'b')) AS photos(seq,speaker);
        INSERT INTO messages(seq,speaker_id,client_message_id,origin,body_type,attachment_id,created_at)
        SELECT message_seq,uploader_id,gen_random_uuid(),'human','image',id,'2024-02-29T16:04:00Z' FROM attachments;
        INSERT INTO favorites(user_id,message_seq) VALUES ('a',2),('b',3);
        UPDATE room_sequence SET seq=9;
      `);
    } finally {
      await db.close();
    }
  }});

  async function history(query: string, cookie: string = a) {
    const response = await app.call('room/messages?' + query, { cookie });
    assert.equal(response.status, 200);
    return (response.body as MessagePage).messages.map(message => message.seq);
  }

  assert.deepEqual(await history('filter=search&date=2024-02-29'), [2, 3, 5, 6]);
  assert.deepEqual(await history('date=2024-02'), [1, 2, 3, 5, 6]);
  assert.deepEqual(await history('date=2024'), [1, 2, 3, 4, 5, 6, 8, 9]);
  assert.deepEqual(await history('date=2024-03-01&body_type=image'), [8, 9]);
  assert.deepEqual(await history('date=2024-02&from_time=23:59&to_time=23:59'), [1, 3]);
  assert.deepEqual(await history('date=2024-02-29&from_time=00:03&to_time=00:03&body_type=call'), [5]);
  assert.deepEqual(await history('body_type=call&from_time=00:04'), []);
  assert.deepEqual(await history('filter=search&date=2024-02-29&from_time=00:00&to_time=00:00&speaker_id=a&body_type=text&q=青山%25_%20x'), [2]);
  assert.deepEqual(await history('filter=images&speaker_id=a'), [8]);
  assert.deepEqual(await history('filter=images&speaker_id=b'), [9]);
  assert.deepEqual(await history('filter=favorites&date=2024-02-29'), [2]);
  assert.deepEqual(await history('filter=favorites&date=2024-02-29', b), [3]);
  assert.deepEqual(await history('after_seq=6'), [7, 8, 9]);

  for (const query of [
    'date=2023-02-29', 'date=2024-04-31', 'date=2024-00', 'date=2024-2', 'date=',
    'date=2024&date=2025', 'from_time=24:00', 'from_time=2:00', 'to_time=10:60',
    'from_time=13:00&to_time=12:00', 'speaker_id=c', 'body_type=video',
    'q=%00', 'filter=other',
  ]) {
    const response = await app.call('room/messages?' + query, { cookie: a });
    assert.equal(response.status, 400, query);
    assert.deepEqual(response.body, { error: 'invalid_search' });
  }
  assert.equal((await app.call('room/messages?date=2024')).status, 401);
  assert.equal((await app.call('room/messages?before_seq=3&after_seq=1', {cookie: a})).status, 400);
});

test('filtered pagination stays unique after recall and full history can catch up in order', async t => {
  const app = await boot();
  t.after(app.cleanup);
  const cookie = await app.login(app.accounts[0]);
  await app.restart({ beforeOpen: async () => {
    const db = new PGlite(app.dbPath);
    try {
      await db.exec(`
        INSERT INTO messages(seq,speaker_id,client_message_id,origin,body_type,body,created_at)
        SELECT seq,'a',gen_random_uuid(),'human','text','合成消息 ' || seq,
          '2026-12-31T16:00:00Z'::timestamptz + (seq % 29) * interval '1 minute'
        FROM generate_series(1,115) seq;
        UPDATE room_sequence SET seq=115;
      `);
    } finally {
      await db.close();
    }
  }});
  async function page(query: string) {
    const response = await app.call('room/messages?' + query, { cookie });
    assert.equal(response.status, 200);
    return response.body as MessagePage;
  }
  const search = 'filter=search&date=2027-01-01&speaker_id=a&q=合成';
  const latest = await page(search);
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.more, true);
  assert.equal((await app.call('room/messages/64', { cookie, method: 'DELETE' })).status, 200);
  const previous = await page(search + '&before_seq=' + latest.messages[0].seq);
  const first = await page(search + '&before_seq=' + previous.messages[0].seq);
  assert.equal(previous.more, true);
  assert.equal(first.more, false);
  const combined = [...first.messages, ...previous.messages, ...latest.messages].map(message => message.seq);
  assert.deepEqual(combined, Array.from({ length: 115 }, (_, i) => i + 1).filter(seq => seq !== 64));

  // An out-of-order live message must not move the reconnect cursor past an older withdrawal.
  const cache = new Map<number, Message>();
  const earlier = await page('after_seq=50');
  const later = await page('after_seq=100');
  mergeMessages(cache, later.messages.toReversed());
  assert.equal(advanceCursor(50, cache), 50);
  mergeMessages(cache, earlier.messages.toReversed());
  assert.equal(advanceCursor(50, cache), 115);
  assert.ok(cache.get(64)?.recalled);
  assert.deepEqual((await app.call('room/recalls', { cookie })).body, [64]);
});
