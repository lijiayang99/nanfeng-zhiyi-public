import {VIDEO_CONVERT_MS} from '../../../packages/contracts/video-upload.ts';
import {inspectMp4} from '../../../packages/contracts/mp4.ts';
// This worker accepts self-contained, unfragmented MP4/MOV sources. Never guess a
// format from user-controlled paths, extensions, MIME or a playlist body.
export const videoLimits = Object.freeze({
  inputBytes: 24 * 1024 * 1024, outputBytes: 12 * 1024 * 1024, coverBytes: 512 * 1024,
  duration: 30, fps: 30, timeoutMs: VIDEO_CONVERT_MS,
} as const);

type Failure = 'busy' | 'canceled' | 'timeout' | 'unsupported' | 'limit' | 'invalid' | 'worker' | 'cleanup';
export class ShortVideoError extends Error {
  readonly code: Failure;
  constructor(code: Failure) {
    super(code);
    this.code = code;
  }
}
export function rejectVideo(code: Failure = 'invalid'): never { throw new ShortVideoError(code); }

export function inspectContainer(bytes:Buffer){
  return inspectMp4(bytes,rejectVideo);
}
