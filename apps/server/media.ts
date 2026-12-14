import { constants } from 'node:fs';
import { mkdir, open, readFile, statfs, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2048;

export type PreparedMedia = {
  kind: 'image' | 'audio';
  mime: string;
  ext: string;
  bytes: number;
  width: number | null;
  height: number | null;
  data: Buffer;
};
export type MediaError = 'unsupported' | 'invalid' | 'too_large';

const has = (buffer: Buffer, offset: number, bytes: readonly number[]) =>
  buffer.length >= offset + bytes.length && bytes.every((byte, index) => buffer[offset + index] === byte);
const ascii = (buffer: Buffer, start: number, length: number, text: string) =>
  buffer.length >= start + length && buffer.toString('latin1', start, start + length) === text;

function sniffImage(input: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (has(input, 0, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (has(input, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (ascii(input, 0, 4, 'RIFF') && ascii(input, 8, 4, 'WEBP')) return 'webp';
  return null;
}
function sniffAudio(input: Buffer): { mime: string; ext: string } | null {
  if (has(input, 0, [0x1a, 0x45, 0xdf, 0xa3])) return { mime: 'audio/webm', ext: 'webm' };
  if (ascii(input, 4, 4, 'ftyp')) return { mime: 'audio/mp4', ext: 'm4a' };
  if (ascii(input, 0, 4, 'OggS')) return { mime: 'audio/ogg', ext: 'ogg' };
  return null;
}

// Re-encodes images (drops EXIF/GPS and other metadata), limits dimensions and
// only accepts real JPEG/PNG/WebP bytes rather than a declared content type.
export async function prepareImage(input: Buffer): Promise<PreparedMedia | MediaError> {
  if (input.length > MAX_IMAGE_BYTES) return 'too_large';
  const format = sniffImage(input);
  if (!format) return 'unsupported';
  let metadata;
  try {
    metadata = await sharp(input, { limitInputPixels: 40_000_000, failOn: 'error' }).metadata();
  } catch { return 'invalid'; }
  if (!metadata.width || !metadata.height) return 'invalid';
  const keepAlpha = format === 'png' && Boolean(metadata.hasAlpha);
  try {
    const pipeline = sharp(input, { limitInputPixels: 40_000_000, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_IMAGE_EDGE, height: MAX_IMAGE_EDGE, fit: 'inside', withoutEnlargement: true });
    const { data, info } = keepAlpha
      ? await pipeline.png({ compressionLevel: 8 }).toBuffer({ resolveWithObject: true })
      : await pipeline.jpeg({ quality: 82 }).toBuffer({ resolveWithObject: true });
    return {
      kind: 'image', mime: keepAlpha ? 'image/png' : 'image/jpeg',
      ext: keepAlpha ? 'png' : 'jpg', bytes: data.length,
      width: info.width ?? null, height: info.height ?? null, data,
    };
  } catch { return 'invalid'; }
}

// Audio is stored as recorded after checking the real container signature; the
// browser needs the original codec, so no re-encode happens here.
export async function prepareAudio(input: Buffer): Promise<PreparedMedia | MediaError> {
  if (input.length > MAX_AUDIO_BYTES) return 'too_large';
  const audio = sniffAudio(input);
  if (!audio) return 'unsupported';
  return { kind: 'audio', mime: audio.mime, ext: audio.ext, bytes: input.length, width: null, height: null, data: input };
}

const STORAGE_KEY = /^[a-f0-9]{48}\.(jpg|png|webp|webm|m4a|ogg)$/;

export class MediaStore {
  readonly root: string;
  constructor(root: string) { this.root = root; }
  async init() { await mkdir(this.root, { recursive: true, mode: 0o700 }); }
  async hasSpace() {
    const {bavail, bsize} = await statfs(this.root);
    // Leave room for chat history and system services instead of evicting media.
    return bavail * bsize > 1024 ** 3;
  }
  async save(data: Buffer, ext: string): Promise<string> {
    if (!/^(jpg|png|webp|webm|m4a|ogg)$/.test(ext)) throw new Error('bad extension');
    const key = `${randomBytes(24).toString('hex')}.${ext}`;
    await writeFile(join(this.root, key), data, { mode: 0o600, flag: 'wx', flush: true });
    return key;
  }
  async read(key: string): Promise<Buffer> {
    if (!STORAGE_KEY.test(key)) throw new Error('bad storage key');
    return readFile(join(this.root, key));
  }
  // A damaged or substituted attachment cannot turn a small voice request
  // into an unbounded read or a request for media outside the room.
  async readVoice(key: string, bytes: number): Promise<Buffer> {
    if (!/^[a-f0-9]{48}\.(webm|m4a|ogg)$/.test(key) ||
        !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_AUDIO_BYTES) throw new Error('invalid_voice');
    const file = await open(join(this.root, key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== bytes) throw new Error('invalid_voice');
      const audio = Buffer.alloc(bytes);
      try {
        for (let pos = 0; pos < bytes;) {
          const { bytesRead } = await file.read(audio, pos, bytes - pos, pos);
          if (!bytesRead) throw new Error('invalid_voice');
          pos += bytesRead;
        }
        if ((await file.stat()).size !== bytes) throw new Error('invalid_voice');
        return audio;
      } catch (error) {
        audio.fill(0);
        throw error;
      }
    } finally { await file.close(); }
  }
  async remove(key: string): Promise<void> {
    await this.unlink(key).catch(() => undefined);
  }
  async unlink(key: string): Promise<void> {
    if (!STORAGE_KEY.test(key)) throw new Error('bad storage key');
    await unlink(join(this.root, key)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}
