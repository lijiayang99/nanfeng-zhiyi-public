import {inspectVideoSource} from '../../../packages/contracts/mp4.ts';
import { inspectContainer, rejectVideo, videoLimits } from './mp4.ts';
import { runTool, type Input, type Work } from './tool.ts';

type Colors = {
  color_transfer?: string; color_primaries?: string; color_space?: string;
  side_data_list?: { rotation?: number; side_data_type?: string }[];
};
function checkSDR(data:Colors){
  const {color_transfer:transfer,color_primaries:primaries,color_space:space}=data;
  if ((transfer && !['unknown','bt709','bt470bg','smpte170m'].includes(transfer)) ||
      (primaries && !['unknown','bt709','bt470bg','smpte170m'].includes(primaries)) ||
      (space && !['unknown','bt709','bt470bg','smpte170m'].includes(space)) ||
      data.side_data_list?.some(side=>/DOVI|Dolby|HDR|Mastering display|Content light|ambient viewing/i.test(side.side_data_type??'')))
    rejectVideo('unsupported');
}
type Stream = Colors & {
  codec_type: string; codec_name: string; duration: string; nb_frames: string;
  width: number; height: number; pix_fmt: string; sample_aspect_ratio?: string;
  avg_frame_rate: string; r_frame_rate: string; profile?: string; field_order?: string;
  disposition: { attached_pic: number };
  channels: number; sample_rate: string;
};
type Frame = Colors & {
  media_type: string; best_effort_timestamp_time: string; duration_time: string;
  width: number; height: number; pix_fmt: string; channels: number; nb_samples: number;
};

function parse<T>(data: Buffer): T {
  try { return JSON.parse(data.toString('utf8')); }
  catch { rejectVideo(); }
}

function rate(text: string) {
  const [a, b] = text.split('/').map(Number);
  if (!(a > 0 && b > 0 && a / b <= videoLimits.fps)) rejectVideo('limit');
  return a / b;
}

function duration(text: string) {
  const seconds = Number(text);
  if (!(seconds > 0 && seconds <= videoLimits.duration)) rejectVideo('limit');
  return seconds;
}

function checkFrames(frames: Frame[], video: Stream, audio?: Stream) {
  let count = 0, samples = 0, lastVideo = -1, lastAudio = -1, videoEnd = 0, audioEnd = 0;
  for (const frame of frames) {
    const start = Number(frame.best_effort_timestamp_time);
    const end = start + duration(frame.duration_time);
    if (!(start >= 0 && end <= videoLimits.duration + 0.000002)) rejectVideo('limit');
    if (frame.media_type === 'video') {
      checkSDR(frame);
      if (frame.width !== video.width || frame.height !== video.height || frame.pix_fmt !== video.pix_fmt ||
          start <= lastVideo || (!count && start > 0.001)) rejectVideo();
      if (++count > videoLimits.fps * videoLimits.duration || start - lastVideo < 1 / videoLimits.fps - 0.000002) {
        rejectVideo('limit');
      }
      videoEnd = end;
      lastVideo = start;
    } else if (frame.media_type === 'audio' && audio) {
      if (frame.channels !== audio.channels || !(frame.nb_samples > 0) || start <= lastAudio) rejectVideo();
      samples += frame.nb_samples;
      if (samples > videoLimits.duration * Number(audio.sample_rate) + 1024) rejectVideo('limit');
      audioEnd = end;
      lastAudio = start;
    } else rejectVideo('unsupported');
  }
  if (count !== Number(video.nb_frames) || Math.abs(videoEnd - Number(video.duration)) > 0.002 ||
      (audio && (!samples || Math.abs(audioEnd - Number(audio.duration)) > 0.05))) rejectVideo();
}

export async function inspectFile(work: Work, name: Input, bytes: Buffer) {
  const container = name==='source.mp4'
    ? inspectVideoSource(bytes,rejectVideo)
    : {...inspectContainer(bytes),codec:'h264' as const,quickTime:false};
  const metadata = parse<{ streams: Stream[]; format: { duration: string } }>(await runTool(work, name, [
    '-show_entries', 'stream=codec_type,codec_name,profile,width,height,pix_fmt,sample_aspect_ratio,color_transfer,color_space,color_primaries,' +
      'field_order,avg_frame_rate,r_frame_rate,nb_frames,duration,channels,sample_rate:' +
      'stream_disposition=attached_pic:stream_side_data=side_data_type,rotation:format=duration', '-of', 'json',
  ]));
  const seconds = duration(metadata.format.duration);
  const video = metadata.streams.find(s => s.codec_type === 'video');
  const audio = metadata.streams.find(s => s.codec_type === 'audio');
  if (!video || video.codec_name !== container.codec ||
      (video.codec_name==='hevc' && video.profile!=='Main') || video.disposition.attached_pic !== 0 ||
      container.hasAudio !== Boolean(audio) || metadata.streams.length !== (audio ? 2 : 1) ||
      video.pix_fmt !== 'yuv420p' || (video.sample_aspect_ratio && video.sample_aspect_ratio !== '1:1') ||
      (video.field_order && video.field_order !== 'progressive')) rejectVideo('unsupported');
  checkSDR(video);
  const { width, height } = video;
  if (!(Math.min(width, height) >= 16 && Math.min(width, height) <= 1080 &&
      Math.max(width, height) <= 1920 && width % 2 === 0 && height % 2 === 0 &&
      Number(video.nb_frames) > 0 && Number(video.nb_frames) <= videoLimits.duration * videoLimits.fps)) {
    rejectVideo('limit');
  }
  const videoSeconds = duration(video.duration);
  const fps = rate(video.avg_frame_rate);
  rate(video.r_frame_rate);
  const rotation = video.side_data_list?.find(item => item.rotation !== undefined)?.rotation ?? 0;
  if (![0, 90, -90, 180, -180, 270, -270].includes(rotation)) rejectVideo('unsupported');
  if (audio && (audio.codec_name !== 'aac' || ![1,2].includes(audio.channels) ||
      !(Number(audio.sample_rate) >= 8000 && Number(audio.sample_rate) <= 48000))) rejectVideo('unsupported');
  const audioSeconds = audio ? duration(audio.duration) : 0;
  if (Math.abs(seconds - Math.max(audioSeconds, videoSeconds)) > 0.002) rejectVideo();
  const decoded = parse<{ frames: Frame[] }>(await runTool(work, name, [
    '-show_frames', '-show_entries', 'frame=media_type,width,height,pix_fmt,' +
      'best_effort_timestamp_time,duration_time,nb_samples,channels,color_transfer,color_primaries,color_space:' +
      'frame_side_data=side_data_type', '-of', 'json',
  ]));
  checkFrames(decoded.frames, video, audio);
  const swap = Math.abs(rotation) % 180 !== 0;
  return {
    width: swap ? height : width, height: swap ? width : height, rotation,
    fps, frames: Number(video.nb_frames), durationMs: Math.round(seconds * 1000),
    videoSeconds, audioSeconds, hasAudio:container.hasAudio, fastStart:container.fastStart,
  };
}
