import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_AUDIO_BYTES, MediaStore } from '../apps/server/media.ts';
import { voiceFormat } from '../apps/server/audioTracks.ts';
import { sampleWebm } from './helpers.ts';

// Minimal declarations for the track inspector, not decoder fixtures.
function u32(n:number) {
  const value = Buffer.alloc(4);
  value.writeUInt32BE(n);
  return value;
}
function box(id:string,...buffers:Buffer[]) {
  const contents = Buffer.concat(buffers);
  return Buffer.concat([u32(8+contents.length),Buffer.from(id),contents]);
}
function track(handler:string,codec:string) {
  const hdlr = box('hdlr',Buffer.alloc(8),Buffer.from(handler));
  const stsd = box('stsd',Buffer.alloc(4),u32(1),box(codec,Buffer.alloc(28)));
  return box('trak',box('mdia',hdlr,box('minf',box('stbl',stsd))));
}
const ftyp = box('ftyp',Buffer.from('M4A '),u32(0));
const mdat = box('mdat',Buffer.from('vide and V_VP9 are not track headers'));
const voice = track('soun','mp4a'), picture = track('vide','avc1');

test('MP4 checks every track, independent of order, metadata and fragments',()=>{
  const movie = box('moov',voice);
  const extended = Buffer.concat([u32(1),Buffer.from('moov'),u32(0),u32(movie.length+8),voice]);
  for (const data of [[ftyp,mdat,movie],[ftyp,extended,box('moof'),mdat,box('moof'),mdat]]) {
    assert.deepEqual(voiceFormat(Buffer.concat(data)),{mime:'audio/mp4',ext:'m4a'});
  }
  for (const parts of [[picture],[voice,picture],[picture,voice],[track('soun','avc1')],[box('trak')],[]]) {
    assert.equal(voiceFormat(Buffer.concat([ftyp,box('moov',...parts),mdat])),null);
  }
  assert.equal(voiceFormat(Buffer.concat([ftyp,movie,mdat,box('moov',picture)])),null);
  assert.equal(voiceFormat(Buffer.concat([ftyp,movie])),null);
});

test('WebM permits open-ended streaming segments, checks video after audio',()=>{
  const audio = sampleWebm();
  assert.deepEqual(voiceFormat(audio),{mime:'audio/webm',ext:'webm'});
  assert.equal(voiceFormat(sampleWebm(true)),null);
  const mismatch = Buffer.from(audio);
  mismatch.write('V_VP09',mismatch.indexOf('A_OPUS'));
  assert.equal(voiceFormat(mismatch),null);
  assert.equal(voiceFormat(Buffer.concat([audio,sampleWebm(true)])),null);
});

function page(serial:number,first:boolean,packet:Buffer) {
  const header = Buffer.alloc(28);
  header.write('OggS');
  header[5]=first ? 2 : 4;
  header.writeUInt32LE(serial,14);
  header.writeUInt32LE(first ? 0 : 1,18);
  header[26]=1;
  header[27]=packet.length;
  return Buffer.concat([header,packet]);
}
const head = page(0,true,Buffer.concat([Buffer.from('OpusHead'),Buffer.alloc(11)]));
const tail = page(0,false,Buffer.from('a synthetic packet'));
test('Ogg checks each logical stream and rejects incomplete pages',()=>{
  const picture = page(1,true,Buffer.from('\x80theora','latin1'));
  assert.deepEqual(voiceFormat(Buffer.concat([head,tail])),{mime:'audio/ogg',ext:'ogg'});
  for (const parts of [[head,picture,tail],[head,tail,picture],[picture],[tail],[head,tail.subarray(0,-1)]])
    assert.equal(voiceFormat(Buffer.concat(parts)),null);
});

test('truncated lengths, partial headers, unsupported and oversized input fail closed',()=>{
  for (const data of [sampleWebm(),Buffer.concat([ftyp,box('moov',voice),mdat]),Buffer.concat([head,tail])]) {
    for(let i=0;i<data.length;i++)assert.equal(voiceFormat(data.subarray(0,i)),null);
  }
  for (const data of [Buffer.from('RIFF'),Buffer.from('1a45dfa301fffffffffffffe','hex'),
    Buffer.concat([ftyp,u32(1),Buffer.from('moov'),u32(1),u32(16)]),
    Buffer.concat([ftyp,u32(3),Buffer.from('moov')]), Buffer.alloc(MAX_AUDIO_BYTES+1)]) {
    assert.equal(voiceFormat(data),null);
  }
});

test('the structural budget is independent of total bytes',()=>{
  const many = Array<Buffer>(32768).fill(box('free'));
  assert.equal(voiceFormat(Buffer.concat([ftyp,...many,box('moov',voice),mdat])),null);
});

test('转写仅能从本地读取与附件记录大小相同的普通录音文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'nf-voice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const media = new MediaStore(dir);
  const recording = sampleWebm();
  const key = await media.save(recording, 'webm');
  const alias = '0'.repeat(48) + '.webm';
  await symlink(key, join(dir, alias));
  assert.deepEqual(await media.readVoice(key, recording.length), recording);
  for (const name of [alias, '../' + key, 'https://invalid.test/' + key, await media.save(recording, 'jpg')]) {
    await assert.rejects(media.readVoice(name, recording.length));
  }
  for (const bytes of [0, recording.length - 1, recording.length + 1, MAX_AUDIO_BYTES + 1]) {
    await assert.rejects(media.readVoice(key, bytes));
  }
});
