// Shared byte-level check before upload and again inside the isolated worker.
type Box = { type: string; body: number; end: number };
const brands = new Set(['isom','iso2','mp41','mp42','avc1']);
type Reject = (code?: 'unsupported' | 'invalid') => never;
type Source = { codec: 'h264' | 'hevc'; quickTime: boolean; hasAudio: boolean; fastStart: boolean };

// Only the incoming file gets the wider profile. The transcoder's output
// must still be an ordinary H.264 MP4 and has the original return shape.
export function inspectMp4(input: Uint8Array, rejectVideo: Reject) {
  const { hasAudio, fastStart } = inspect(input, rejectVideo, false);
  return { hasAudio, fastStart };
}

export function inspectVideoSource(input: Uint8Array, rejectVideo: Reject): Source {
  return inspect(input, rejectVideo, true);
}

function inspect(input: Uint8Array, rejectVideo: Reject, source: boolean): Source {
  const view=new DataView(input.buffer,input.byteOffset,input.byteLength);
  const bytes={
    length:input.byteLength,
    readUInt32BE:(offset:number)=>view.getUint32(offset),
    readUInt16BE:(offset:number)=>view.getUint16(offset),
    readBigUInt64BE:(offset:number)=>view.getBigUint64(offset),
  };
  function codeAt(offset:number){
    return String.fromCharCode(input[offset],input[offset+1],input[offset+2],input[offset+3]);
  }
  let budget = 4096;
  function boxes(from: number, end: number) {
    const list: Box[] = [];
    while (from < end) {
      if (--budget < 0 || end - from < 8) rejectVideo();
      const size = bytes.readUInt32BE(from);
      // No open-ended or 64-bit boxes in this deliberately narrow profile.
      if (size < 8 || size > end - from) rejectVideo();
      list.push({ type: codeAt(from+4), body: from+8, end: from+size });
      from += size;
    }
    return list;
  }
  function one(list: Box[], type: string) {
    const found = list.filter(box => box.type === type);
    if (found.length !== 1) rejectVideo();
    return found[0];
  }
  function children(parent: Box, allowed: string[], header = 0) {
    if (parent.body + header > parent.end) rejectVideo();
    const list = boxes(parent.body + header, parent.end);
    if (list.some(box => !allowed.includes(box.type))) rejectVideo('unsupported');
    return list;
  }
  function singleEntry(box: Box) {
    if (box.end - box.body < 16 || bytes.readUInt32BE(box.body) !== 0 ||
        bytes.readUInt32BE(box.body+4) !== 1) rejectVideo('unsupported');
    const entries = boxes(box.body+8,box.end);
    if (entries.length !== 1) rejectVideo('unsupported');
    return entries[0];
  }
  function optional(list: Box[], type: string) {
    return list.some(box => box.type === type) ? one(list, type) : undefined;
  }

  // Validate the decoder record and parameter-set framing. Decoding,
  // pixel format and stream-level colour checks remain worker duties.
  function videoConfig(entry: Box, hevc: boolean) {
    const list = children(entry, ['avcC','hvcC','pasp','fiel','colr','clap','gama','btrt','free'], 78);
    if (!bytes.readUInt16BE(entry.body+24) || !bytes.readUInt16BE(entry.body+26) ||
        list.some(box => box.type === (hevc ? 'avcC' : 'hvcC'))) rejectVideo('unsupported');
    const colour = optional(list, 'colr');
    if (colour) {
      const size = colour.end - colour.body;
      if (!((size === 10 && codeAt(colour.body) === 'nclc') || (size === 11 && codeAt(colour.body) === 'nclx')) ||
          ![1,2,4,5,6,7,13].includes(bytes.readUInt16BE(colour.body+6))) rejectVideo('unsupported');
    }
    const {body, end} = one(list, hevc ? 'hvcC' : 'avcC');
    if (end-body < (hevc ? 23 : 7) || input[body] !== 1) rejectVideo('unsupported');
    let at = body;
    function units(count: number, kind: number) {
      if (!count || count > 256) rejectVideo();
      for (let n=0; n<count; n++) {
        if (at+2 > end) rejectVideo();
        const length = bytes.readUInt16BE(at);
        at += 2;
        if (length < (hevc ? 3 : kind === 7 ? 4 : 2) || at+length > end || (input[at]&128)) rejectVideo();
        if (hevc) {
          if ((input[at]>>1) !== kind || !(input[at+1]&7)) rejectVideo();
        } else if ((input[at]&31) !== kind || (kind === 7 && input[at+1] !== input[body+1])) rejectVideo();
        at += length;
      }
    }
    if (hevc) {
      // Main profile, 4:2:0, 8-bit. Exclude Main10 and Dolby Vision.
      if ((input[body+1]&31) !== 1 || input[body+16] !== 0xfd ||
          input[body+17] !== 0xf8 || input[body+18] !== 0xf8 || (input[body+21]&3) === 2)
        rejectVideo('unsupported');
      const seen = new Set<number>();
      at = body + 23;
      for (let n=0; n<input[body+22]; n++) {
        if (at+3 > end) rejectVideo();
        const type = input[at++] & 0x7f;
        if (seen.has(type) || ![32,33,34,39,40].includes(type)) rejectVideo('unsupported');
        seen.add(type);
        const count = bytes.readUInt16BE(at);
        at += 2;
        units(count,type);
      }
      if (![32,33,34].every(type => seen.has(type))) rejectVideo();
    } else {
      if (![66,77,88,100].includes(input[body+1]) || (input[body+4]&3) === 2) rejectVideo('unsupported');
      at = body+6;
      units(input[body+5]&31,7);
      if (at >= end) rejectVideo();
      units(input[at++],8);
      if (at < end) {
        if (end-at !== 4 || input[body+1] !== 100 || bytes.readUInt32BE(at) !== 0xfdf8f800)
          rejectVideo('unsupported');
        at += 4;
      }
    }
    if (at !== end) rejectVideo();
  }

  // MPEG-4 descriptors use one to four length octets, including padded
  // lengths in QuickTime. Reject URL/dependency flags and non-AAC mp4a.
  function aac(config: Box) {
    function descriptor(start: number, end: number, tag: number) {
      if (start >= end || input[start++] !== tag) rejectVideo();
      let length = 0;
      for (let n=0; n<4 && start<end; n++) {
        const byte = input[start++];
        length = length*128 + (byte&127);
        if (!(byte&128)) {
          if (start+length > end) rejectVideo();
          return {body:start, end:start+length};
        }
      }
      return rejectVideo();
    }
    if (config.end-config.body < 4 || bytes.readUInt32BE(config.body) !== 0) rejectVideo();
    const es = descriptor(config.body+4, config.end, 3);
    if (es.end !== config.end || es.end-es.body < 3 || (input[es.body+2]&0xe0)) rejectVideo('unsupported');
    const decoder = descriptor(es.body+3, es.end, 4);
    if (decoder.end-decoder.body < 13 || input[decoder.body] !== 0x40 || input[decoder.body+1] !== 0x15)
      rejectVideo('unsupported');
    const asc = descriptor(decoder.body+13, decoder.end, 5);
    if (asc.end !== decoder.end || asc.end-asc.body < 2) rejectVideo();
    const head = bytes.readUInt16BE(asc.body);
    if ((head>>11) !== 2 || ((head>>7)&15) > 12 || ![1,2].includes((head>>3)&15)) rejectVideo('unsupported');
    if (decoder.end < es.end) {
      const sl = descriptor(decoder.end, es.end, 6);
      if (sl.end !== es.end || sl.end-sl.body !== 1 || input[sl.body] !== 2) rejectVideo();
    }
  }

  function audioConfig(entry: Box, qt: boolean) {
    if (entry.end-entry.body < 28) rejectVideo();
    const version = bytes.readUInt16BE(entry.body+8);
    if (version > (qt ? 2 : 0)) rejectVideo('unsupported');
    const list = children(entry,['esds','wave','chan','btrt','free'],[28,44,64][version]);
    if (version === 2 && bytes.readUInt32BE(entry.body+28) !== 72) rejectVideo();
    const wave = optional(list,'wave');
    if (!wave) return aac(one(list,'esds'));
    if (!qt || optional(list,'esds')) rejectVideo('unsupported');
    const inner = children(wave,['frma','mp4a','esds','\0\0\0\0']);
    const format = one(inner,'frma');
    if (format.end-format.body !== 4 || codeAt(format.body) !== 'mp4a') rejectVideo('unsupported');
    aac(one(inner,'esds'));
  }

  const top = boxes(0, bytes.length);
  const type = one(top,'ftyp'), data = one(top,'mdat'), movie = one(top,'moov');
  const size = type.end-type.body;
  if (top[0] !== type || size < 8 || size > 256 || size%4 ||
      top.some(box => !['ftyp','free','wide','moov','mdat'].includes(box.type)) || data.body === data.end) rejectVideo('unsupported');
  const major = codeAt(type.body), quickTime = major === 'qt  ';
  if (quickTime ? (!source || size < 12) : !brands.has(major)) rejectVideo('unsupported');
  for (let p=type.body+8; p<type.end; p+=4) {
    if ((codeAt(p) === 'qt  ') !== quickTime) rejectVideo('unsupported');
  }
  const moov = children(movie,['mvhd','trak','udta','free',...(quickTime ? ['meta'] : [])]);
  one(moov,'mvhd');
  const metadata = optional(moov,'meta');
  if (metadata) children(metadata, ['hdlr','keys','ilst','free'], 0);
  const tracks = moov.filter(box=>box.type==='trak');
  if (!tracks.length || tracks.length > 2) rejectVideo('unsupported');
  let video: Source['codec'] | undefined, audio = false;
  for (const track of tracks) {
    const trak = children(track,['tkhd','edts','mdia','udta','free',...(quickTime ? ['tapt'] : [])]);
    const media = children(one(trak,'mdia'),['mdhd','hdlr','minf','elng','free']);
    const handler = one(media,'hdlr');
    if (handler.end-handler.body < 24 || bytes.readUInt32BE(handler.body) !== 0 ||
        (quickTime ? codeAt(handler.body+4) !== 'mhlr' : bytes.readUInt32BE(handler.body+4) !== 0)) rejectVideo('unsupported');
    const info = children(one(media,'minf'),['vmhd','smhd','dinf','stbl','free',...(quickTime ? ['hdlr'] : [])]);
    const reference = singleEntry(one(children(one(info,'dinf'),['dref']),'dref'));
    if ((reference.type !== 'url ' && !(quickTime && reference.type === 'alis')) ||
        reference.end-reference.body !== 4 || bytes.readUInt32BE(reference.body) !== 1) rejectVideo('unsupported');
    const dataHandler = optional(info,'hdlr');
    if (dataHandler && (dataHandler.end-dataHandler.body < 24 || bytes.readUInt32BE(dataHandler.body) !== 0 ||
        codeAt(dataHandler.body+4) !== 'dhlr' || !['url ','alis'].includes(codeAt(dataHandler.body+8)))) rejectVideo('unsupported');
    const table = children(one(info,'stbl'),['stsd','stts','stss','ctts','stsc','stsz','stco','co64',
      'sgpd','sbgp','sdtp','free',...(source ? ['cslg','stps'] : [])]);
    const codec = singleEntry(one(table,'stsd'));
    if (codec.end-codec.body < 8 || bytes.readUInt16BE(codec.body+6) !== 1) rejectVideo('unsupported');
    const kind = codeAt(handler.body+8);
    if (kind === 'vide' && !video && (codec.type === 'avc1' || (source && ['hev1','hvc1'].includes(codec.type)))) {
      video = codec.type === 'avc1' ? 'h264' : 'hevc';
      one(info,'vmhd');
      videoConfig(codec,video === 'hevc');
    } else if (kind === 'soun' && !audio && codec.type === 'mp4a') {
      audio = true;
      one(info,'smhd');
      audioConfig(codec,quickTime);
    } else rejectVideo('unsupported');
    const locations = table.filter(box => box.type==='stco' || box.type==='co64');
    if (locations.length !== 1 || locations[0].end-locations[0].body < 8) rejectVideo();
    const offsets = locations[0], width = offsets.type==='co64' ? 8 : 4;
    const count = bytes.readUInt32BE(offsets.body+4);
    if (bytes.readUInt32BE(offsets.body) !== 0 || !count || count > 4096 || offsets.end-offsets.body !== 8+width*count) rejectVideo();
    for (let p=offsets.body+8; p<offsets.end; p+=width) {
      const start = width===8 ? Number(bytes.readBigUInt64BE(p)) : bytes.readUInt32BE(p);
      if (start < data.body || start >= data.end) rejectVideo();
    }
  }
  if (!video) rejectVideo('unsupported');
  return { codec:video, quickTime, hasAudio:audio, fastStart: movie.body < data.body };
}
