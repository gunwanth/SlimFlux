import type { limits } from "./limits.js";
import { fail } from "../pipeline/runtime.js";
export interface StreamInfo {
  index: number;
  codec: string | undefined;
  profile: string | undefined;
  encoder: string | undefined;
  duration: number | undefined;
  bitRate: number | undefined;
  language: string | undefined;
}
export interface AudioTrackInfo extends StreamInfo {
  sampleRate: number | undefined;
  channels: number | undefined;
  channelLayout: string | undefined;
}
export interface VideoTrackInfo extends StreamInfo {
  pixelFormat: string | undefined;
  frameCount: number | undefined;
  averageRate: string | undefined;
  nominalRate: string | undefined;
  fps: number | undefined;
}
export interface MediaMetadata {
  width: number;
  height: number;
  duration: number;
  audio: boolean;
  audioTracks: AudioTrackInfo[];
  video: VideoTrackInfo;
  sizeBytes: number;
  bitRate: number | undefined;
  encoder: string | undefined;
  format: string;
}
export function parseMetadata(
  stdout: string,
  sizeBytes: number,
  policy: ReturnType<typeof limits>,
): MediaMetadata {
  const { maxSeconds, maxPixels } = policy;
  type Stream = {
    index: number;
    codec_name?: string;
    profile?: string;
    pix_fmt?: string;
    avg_frame_rate?: string;
    r_frame_rate?: string;
    nb_frames?: string;
    bit_rate?: string;
    sample_rate?: string;
    channels?: number;
    channel_layout?: string;
    tags?: { language?: string; encoder?: string };
    codec_type: string;
    width: number;
    height: number;
    duration?: string;
    disposition?: { attached_pic: number };
    side_data_list?: { rotation?: number }[];
  };
  const {
    streams,
    format,
  }: {
    streams: Stream[];
    format: {
      duration?: string;
      format_name: string;
      bit_rate?: string;
      size?: string;
      tags?: { encoder?: string };
    };
  } = JSON.parse(stdout);
  const v = streams.find(
    (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
  );
  const containerDuration = Number(format.duration);
  const duration =
    Number.isFinite(containerDuration) && containerDuration > 0
      ? containerDuration
      : Number(v?.duration);
  if (
    !v ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !(v.width >= 2 && v.height >= 2)
  )
    throw fail("INVALID_MEDIA", "Invalid video or duration");
  if (duration > maxSeconds || v.width * v.height > maxPixels)
    throw fail("MEDIA_LIMIT_EXCEEDED", "Input exceeds duration or pixel limit");
  const rotate = v.side_data_list?.some(
    (s) => Math.abs(s.rotation ?? 0) === 90,
  );
  const numeric = (raw?: string) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const rate = (value?: string) => {
    const [n, d] = (value ?? "").split("/").map(Number);
    return n > 0 && d > 0 && Number.isFinite(n / d) && n / d > 0
      ? n / d
      : undefined;
  };
  const streamInfo = (s: Stream): StreamInfo => ({
    index: s.index,
    codec: s.codec_name,
    profile: s.profile,
    encoder: s.tags?.encoder,
    duration: numeric(s.duration),
    bitRate: numeric(s.bit_rate),
    language: s.tags?.language,
  });
  const audioTracks = streams
    .filter((s) => s.codec_type === "audio")
    .map((s) => ({
      ...streamInfo(s),
      sampleRate: numeric(s.sample_rate),
      channels: s.channels,
      channelLayout: s.channel_layout,
    }));
  return {
    width: rotate ? v.height : v.width,
    height: rotate ? v.width : v.height,
    duration,
    audio: audioTracks.length > 0,
    audioTracks,
    video: {
      ...streamInfo(v),
      pixelFormat: v.pix_fmt,
      frameCount: numeric(v.nb_frames),
      averageRate: v.avg_frame_rate,
      nominalRate: v.r_frame_rate,
      fps: rate(v.avg_frame_rate) ?? rate(v.r_frame_rate),
    },
    sizeBytes,
    bitRate: numeric(format.bit_rate),
    encoder: format.tags?.encoder,
    format: format.format_name,
  };
}
