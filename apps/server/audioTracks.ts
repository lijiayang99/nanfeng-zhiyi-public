// Structural admission before transcription only. This does not decode audio,
// inspect metadata or attest to the duration or integrity of encoded samples.
import { MAX_AUDIO_BYTES } from './media.ts';
const maxElements = 32768;
const maxTracks = 16;

function mp4(data: Buffer) {
  let budget = maxElements, tracks = 0, media = false, movie = false;
  // Descend only the fixed paths that contain track declarations. In
  // particular, bytes in mdat (including fragmented MP4) are not box headers.
  type Level = 'file' | 'moov' | 'trak' | 'mdia' | 'minf' | 'stbl' | 'stsd';
  function boxes(start: number, end: number, level: Level): boolean {
    let found = 0;
    for (let p = start; p < end;) {
      if (--budget < 0 || end - p < 8) return false;
      const name = data.toString('latin1', p + 4, p + 8);
      let size = data.readUInt32BE(p), body = p + 8;
      if (size === 1) {
        if (end - p < 16 || data.readUInt32BE(p + 8) !== 0) return false;
        size = data.readUInt32BE(p + 12);
        body += 8;
      } else if (size === 0) size = end - p;
      const next = p + size;
      if (next < body || next > end) return false;
      if (level === 'file') {
        if (p === 0 && (name !== 'ftyp' || next - body < 8)) return false;
        if (name === 'mdat' && next > body) media = true;
        if (name === 'moov') {
          if (movie || !boxes(body, next, 'moov')) return false;
          movie = true;
        }
      } else if (level === 'moov' && name === 'trak') {
        if (++tracks > maxTracks || !boxes(body, next, 'trak')) return false;
      } else if (level === 'trak' && name === 'mdia') {
        if (++found > 1 || !boxes(body, next, 'mdia')) return false;
      } else if (level === 'mdia' && name === 'hdlr') {
        if (found & 1 || next - body < 12 || data.toString('latin1', body+8, body+12) !== 'soun') return false;
        found |= 1;
      } else if (level === 'mdia' && name === 'minf') {
        if (found & 2 || !boxes(body, next, 'minf')) return false;
        found |= 2;
      } else if (level === 'minf' && name === 'stbl') {
        if (++found > 1 || !boxes(body, next, 'stbl')) return false;
      } else if (level === 'stbl' && name === 'stsd') {
        if (++found > 1 || next - body < 8 || !boxes(body+8, next, 'stsd')) return false;
      } else if (level === 'stsd') {
        if (next - body < 28 || !['mp4a','Opus','alac','fLaC','lpcm'].includes(name)) return false;
        found++;
      }
      p = next;
    }
    if (level === 'file') return media && movie && tracks > 0;
    if (level === 'moov') return tracks > 0;
    if (level === 'stsd') return found > 0 && data.readUInt32BE(start-4) === found;
    return found === (level === 'mdia' ? 3 : 1);
  }
  return boxes(0, data.length, 'file');
}

// EBML lengths may use up to eight bytes. An all-ones length is common for
// streaming Segment/Cluster elements from MediaRecorder. No payload scanning.
function webm(data: Buffer) {
  let pos = 0, budget = maxElements, tracks = 0, media = false;
  function vint(end: number, id = false) {
    if (pos >= end || !data[pos]) return -1;
    const first = data[pos++];
    const width = Math.clz32(first) - 23;
    if ((id && width > 4) || pos + width - 1 > end) return -1;
    const mask = 0xff >> width;
    let value = id ? first : first & mask;
    let indefinite = !id && value === mask;
    for (let i = 1; i < width; i++) {
      const byte = data[pos++];
      indefinite = indefinite && byte === 255;
      value = value * 256 + byte;
    }
    return indefinite ? Infinity : value;
  }
  type Level = 'file' | 'header' | 'segment' | 'tracks' | 'entry' | 'cluster' | 'group';
  function elements(end: number, level: Level): boolean {
    let found = 0, streamingCluster = false;
    while (pos < end) {
      if (--budget < 0) return false;
      const id = vint(end, true), length = vint(end);
      if (id < 0 || length < 0) return false;
      const next = pos + length;
      if (level === 'segment' && id === 0x1f43b675) {
        if (!found || pos === end || !length) return false;
        // Unknown-size clusters end at the next sibling. Their children
        // have explicit lengths, so skip encoded samples without copying.
        streamingCluster = length === Infinity;
        if (!streamingCluster && (next > end || !elements(next, 'cluster'))) return false;
        continue;
      }
      if (level === 'file' && id === 0x18538067) {
        if (found !== 1 || (next !== end && length !== Infinity)) return false;
        return elements(end, 'segment') && media;
      }
      if (next > end) return false;
      const cluster = level === 'cluster' || streamingCluster;
      if ((cluster && id === 0xa3) || (level === 'group' && id === 0xa1)) {
        if (length <= 4) return false;
        media = true;
      } else if (cluster && id === 0xa0) {
        if (!elements(next,'group')) return false;
      } else if (level === 'file' && id === 0x1a45dfa3) {
        if (++found > 1 || !elements(next, 'header')) return false;
      } else if (level === 'header' && id === 0x4282) {
        if (++found > 1 || length !== 4 || data.toString('latin1', pos, next) !== 'webm') return false;
      } else if (level === 'segment' && id === 0x1654ae6b) {
        if (++found > 1 || !elements(next, 'tracks')) return false;
      } else if (level === 'segment' && (id === 0x18538067 || id === 0x1a45dfa3)) return false;
      else if (level === 'tracks' && id === 0xae) {
        if (++tracks > maxTracks || !elements(next, 'entry')) return false;
      } else if (level === 'entry' && id === 0x83) {
        if (found & 1 || !length || length > 4 || data.readUIntBE(pos,length) !== 2) return false;
        found |= 1;
      } else if (level === 'entry' && id === 0x86) {
        if (found & 2 || length > 8 || !['A_OPUS','A_VORBIS'].includes(data.toString('latin1',pos,next))) return false;
        found |= 2;
      } else if (level === 'entry' && id === 0xe0) return false; // Video settings
      pos = next;
    }
    if (level === 'file') return false;
    if (level === 'cluster' || level === 'group') return true;
    if (level === 'tracks') return tracks > 0;
    return found === (level === 'entry' ? 3 : 1);
  }
  return elements(data.length, 'file');
}

function ogg(data: Buffer) {
  const streams = new Map<number,number>();
  let pages = 0;
  for (let p = 0; p < data.length;) {
    if (++pages > maxElements || data.length-p < 27 ||
        data.toString('latin1',p,p+4) !== 'OggS' || data[p+4] !== 0) return false;
    const flags = data[p+5], serial = data.readUInt32LE(p+14), index = data.readUInt32LE(p+18);
    const first = p + 27, body = first + data[p+26];
    if (body > data.length || flags > 7) return false;
    let next = body;
    for (let i = first; i < body; i++) next += data[i];
    if (next > data.length) return false;
    // Inspect every beginning-of-stream packet, including multiplexed and
    // chained streams. Do not interpret comments or opaque packets as headers.
    if (flags & 2) {
      if (flags & 1 || streams.size >= maxTracks || streams.has(serial) || index || first === body) return false;
      const size = data[first];
      const head = data.toString('latin1',body,body+Math.min(size,8));
      if (!(size >= 19 && head === 'OpusHead') &&
          !(size >= 30 && head.startsWith('\x01vorbis')) &&
          !(size >= 80 && head === 'Speex   ') &&
          !(size >= 9 && head.startsWith('\x7fFLAC'))) return false;
    } else if (streams.get(serial) !== index) return false;
    streams.set(serial, flags & 4 ? -1 : index + 1);
    p = next;
  }
  return pages > streams.size;
}

export function voiceFormat(data: Buffer) {
  if (data.length < 8 || data.length > MAX_AUDIO_BYTES) return null;
  if (data.readUInt32BE(0) === 0x1a45dfa3 && webm(data)) return { mime:'audio/webm', ext:'webm' };
  if (data.toString('latin1',4,8) === 'ftyp' && mp4(data)) return { mime:'audio/mp4', ext:'m4a' };
  if (data.toString('latin1',0,4) === 'OggS' && ogg(data)) return { mime:'audio/ogg', ext:'ogg' };
  return null;
}
