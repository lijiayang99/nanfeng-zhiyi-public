import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectMp4, inspectVideoSource } from '../packages/contracts/mp4.ts';

// Small structural fixtures only. The decoder suite uses generated clips.
const hex = (s: string) => Buffer.from(s,'hex');
const zero = (n: number) => Buffer.alloc(n);
function u32(n: number) {
  const value = zero(4);
  value.writeUInt32BE(n);
  return value;
}
function box(type: string, ...contents: Buffer[]) {
  const data = Buffer.concat(contents);
  return Buffer.concat([u32(data.length+8),Buffer.from(type,'latin1'),data]);
}
const single = (type: string, entry: Buffer) => box(type,u32(0),u32(1),entry);
const avc = box('avcC',hex('0164000affe100186764000aacd9428db011000003000100000300140f12259601000668ebe3cb22c0fdf8f800'));
const hevc = box('hvcC',hex(
  '0101600000009000000000001ef000fcfdf8f800000f03' +
  'a00001001840010c01ffff01600000030090000003000003001e959809' +
  'a10001002942010101600000030090000003000003001ea014206165959a4932bc05a02000000300200000030141' +
  'a2000100074401c172b42240'));
const aac = box('esds',hex('0000000003808080250002000480808017401500000000012a3f00012a3f0580808005120856e500068080800102'));
const sample = hex('0000000000000001');
const colour = box('colr',Buffer.from('nclc'),hex('000100010001'));
const visual = Buffer.concat([sample,zero(16),hex('00a00060'),zero(50)]);
const audio = (version: number) => {
  const header = zero([28,44,64][version]);
  sample.copy(header);
  header.writeUInt16BE(version,8);
  header.writeUInt16BE(version === 2 ? 3 : 2,16);
  header.writeUInt16BE(16,18);
  header.writeUInt16BE(44100,24);
  if (version === 2) {
    header.writeUInt32BE(72,28);
    header.writeDoubleBE(44100,32);
    header.writeUInt32BE(2,40);
    header.writeUInt32BE(0x7f000000,44);
  }
  return box('mp4a',header,version === 0 ? aac :
    box('wave',box('frma',Buffer.from('mp4a')),box('mp4a',u32(0)),aac,box('\0\0\0\0')),box('chan',zero(16)));
};

type Options = { qt?:boolean; codec?:string; config?:Buffer; version?:number; extra?:Buffer;
  ref?:Buffer; handler?:string; ext?:Buffer; brand?:string; compatible?:string; co64?:boolean };
function fixture({qt=true,codec='hvc1',config=codec==='avc1'?avc:hevc,version,extra=zero(0),
  ref,handler='vide',ext=zero(0),brand=qt?'qt  ':'mp42',compatible=brand,co64=false}:Options={}) {
  const type = box('ftyp',Buffer.from(brand),u32(0),Buffer.from(compatible));
  const data = box('mdat',zero(12));
  const start = type.length+8;
  const track = (entry:Buffer, sound:boolean) => {
    const hdlr = (type:string,kind:string) => box('hdlr',u32(0),Buffer.from(type+kind,'latin1'),zero(12));
    const offset = co64 ? box('co64',u32(0),u32(1),u32(0),u32(start)) : box('stco',u32(0),u32(1),u32(start));
    const table = box('stbl',single('stsd',entry),offset,box('stts'),box('stsc'),box('stsz'),...(qt ? [box('cslg')] : []));
    const info = box('minf',box(sound?'smhd':'vmhd'),qt ? hdlr('dhlr','alis') : zero(0),
      box('dinf',single('dref',ref ?? box(qt?'alis':'url ',u32(1)))),table);
    return box('trak',box('tkhd'),qt ? box('tapt') : zero(0),box('mdia',box('mdhd'),
      hdlr(qt?'mhlr':'\0\0\0\0',sound?'soun':handler),info));
  };
  const movie = box('moov',box('mvhd'),track(box(codec,visual,config,colour,ext),false),
    version === undefined ? zero(0) : track(audio(version),true),
    qt ? box('meta',box('hdlr'),box('keys'),box('ilst')) : zero(0),extra);
  return Buffer.concat([type,data,movie]);
}
function reject(code = 'invalid'): never { throw Error(code); }
const inspect = (b:Uint8Array) => inspectVideoSource(b,reject);
const fails = (b:Uint8Array) => assert.throws(() => inspect(b), /^(Error: )?(invalid|unsupported)$/);
function patch(b:Buffer, marker:string, offset:number, change:Buffer) {
  const copy = Buffer.from(b);
  const at = copy.indexOf(marker);
  assert.ok(at>=0);
  change.copy(copy,at+offset);
  return copy;
}

test('QuickTime 内部别名、音轨 0/1/2 版与纯画面，输出仍只接受 H.264 MP4', () => {
  for (const version of [undefined,0,1,2]) for (const codec of ['avc1','hev1','hvc1']) {
    const file = fixture({version,codec,co64:true});
    const padded = Buffer.concat([zero(13),file,zero(13)]);
    assert.deepEqual(inspect(padded.subarray(13,-13)), {codec:codec==='avc1'?'h264':'hevc',
      quickTime:true,hasAudio:version!==undefined,fastStart:false});
    assert.throws(() => inspectMp4(file,reject),/unsupported/);
  }
  const legacy = fixture({qt:false,codec:'avc1',version:0});
  assert.deepEqual(inspectMp4(legacy,reject),{hasAudio:true,fastStart:false});
  assert.throws(() => inspectMp4(fixture({qt:false}),reject), /unsupported/);
});

test('编码、轨道和品牌必须与配置对应，拒绝缺少参数集和 HDR 附加项', () => {
  for (const opts of [
    {codec:'avc1',config:hevc}, {codec:'hev1',config:avc}, {codec:'av01'}, {handler:'meta'},
    {config:box('hvcC',zero(32))}, {ext:avc}, {ext:hevc}, {ext:box('dvcC')}, {ext:box('clli')},
    {brand:'qt  ',compatible:'isom'}, {qt:false,brand:'qt  '}, {brand:'mp42'},
    {qt:false,compatible:'qt  '}, {version:0,qt:false,ref:box('alis',u32(1))},
  ]) fails(fixture(opts));
  const file = fixture({version:1});
  for (const [marker,offset,bytes] of [
    ['hvcC',21,'f9'],['hvcC',26,'04'],['hvcC',29,'0000'],['hvcC',32,'42'],['colr',10,'0012'],
    ['esds',15,'40'],['esds',21,'6b'],['esds',37,'3a'],['esds',6,'ffffffff'],
    ['frma',4,'736f7774'],['mp4a',12,'0003'],['hvc1',10,'0002'],
  ] as const) fails(patch(file,marker,offset,hex(bytes)));
  fails(patch(fixture({codec:'avc1'}),'avcC',12,hex('68')));
});

test('外部数据、额外轨、分片、重复偏移表和超过 mdat 的 32/64 位偏移拒绝', () => {
  for (const ref of [box('alis',u32(0)),box('url ',u32(0)),box('urn ',u32(1)),
    box('alis',u32(1),Buffer.from('alias')),box('url ',u32(1),Buffer.from('https://invalid.test/'))]) fails(fixture({ref}));
  fails(fixture({extra:box('trak'),version:0}));
  fails(fixture({extra:box('mvex')}));
  fails(Buffer.concat([fixture(),box('moof')]));
  fails(Buffer.concat([fixture(),box('mdat',zero(5))]));
  const file = fixture();
  const start = file.indexOf('mdat')+4;
  for (const offset of [0,start-1,start+12,0xffffffff]) fails(patch(file,'stco',12,u32(offset)));
  fails(patch(file,'stco',8,u32(4097)));
  fails(patch(file,'stts',0,Buffer.from('stco')));
  fails(patch(fixture({co64:true}),'co64',12,u32(1)));
});

test('截断、超预算或伪造长度均由拒绝回调处理，不读越界', () => {
  const file = fixture({version:1});
  for (let n=0; n<file.length; n++) fails(file.subarray(0,n));
  for (const type of ['ftyp','moov','hvcC','esds','wave','stco','dref']) {
    for (const length of [0,1,7,8,0xffffffff]) fails(patch(file,type,-4,u32(length)));
  }
  fails(Buffer.concat([file,...Array<Buffer>(4096).fill(box('free'))]));
});
