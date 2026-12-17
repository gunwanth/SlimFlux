import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  readFile,
  writeFile,
  mkdtemp,
  mkdir,
  rm,
  readdir,
  stat,
  copyFile,
  constants,
} from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { path as packagedFFmpeg } from "@seankit/ffmpeg";
import { path as packagedFFprobe } from "@seankit/ffprobe";
const run = promisify(execFile);
export interface Storage {
  put(
    key: string,
    file: string,
    type: string,
    signal?: AbortSignal,
  ): Promise<void>;
}
export function local(root: string): Storage {
  return {
    async put(key, file, _, signal) {
      signal?.throwIfAborted();
      if (!/^[\w-]+(?:\/[\w-]+)*\.[a-z0-9]+$/i.test(key))
        throw Error("Invalid object name");
      const path = resolve(root, key);
      await mkdir(dirname(path), { recursive: true });
      await copyFile(file, path, constants.COPYFILE_EXCL);
    },
  };
}
export function contentType(name: string) {
  return name.endsWith(".m3u8")
    ? "application/vnd.apple.mpegurl"
    : name.endsWith(".m4s")
      ? "video/iso.segment"
      : "video/mp4";
}
export interface Tools {
  limits?: { maxBytes?: number; maxSeconds?: number; maxPixels?: number };
  ffmpeg?: string;
  ffprobe?: string;
  signal?: AbortSignal;
}
export function mediaTools(o: Tools = {}) {
  return {
    ffmpeg: o.ffmpeg || process.env.FFMPEG_PATH || packagedFFmpeg || "ffmpeg",
    ffprobe:
      o.ffprobe || process.env.FFPROBE_PATH || packagedFFprobe || "ffprobe",
  };
}
export async function doctor(o: Tools = {}) {
  const options = { windowsHide: true, timeout: 15000, signal: o.signal };
  const paths = mediaTools(o);
  const [enc, p, mux, version] = await Promise.all([
    run(paths.ffmpeg, ["-hide_banner", "-encoders"], options),
    run(paths.ffprobe, ["-version"], options),
    run(paths.ffmpeg, ["-hide_banner", "-h", "muxer=hls"], options),
    run(paths.ffmpeg, ["-version"], options),
  ]);
  if (
    !enc.stdout.includes("libx264 ") ||
    !enc.stdout.includes(" aac ") ||
    !mux.stdout.includes("fmp4")
  )
    throw Error("FFmpeg needs libx264, AAC and fMP4 HLS");
  return {
    platform: process.platform,
    arch: process.arch,
    paths,
    encoder: version.stdout.split("\n")[0].trim(),
    probe: p.stdout.split("\n")[0].trim(),
  };
}
export const DEFAULT_MAX_BYTES = 100 * 1024 ** 3;
function limits(o: Tools) {
  const {
    maxBytes = DEFAULT_MAX_BYTES,
    maxSeconds = 21600,
    maxPixels = 8192 * 4320,
  } = o.limits ?? {};
  if (
    ![maxBytes, maxSeconds, maxPixels].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    throw Error("Invalid media limits");
  return { maxBytes, maxSeconds, maxPixels };
}
export async function probe(input: string, o: Tools = {}) {
  const { maxBytes, maxSeconds, maxPixels } = limits(o);
  const file = await stat(input);
  if (!file.isFile()) throw Error("Expected a file");
  if (file.size > maxBytes) throw Error("Input exceeds byte limit");
  const { stdout } = await run(
    mediaTools(o).ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "mov,matroska,webm,avi,flv,mpegts",
      "-show_streams",
      "-show_format",
      "-of",
      "json",
      "-i",
      resolve(input),
    ],
    { signal: o.signal, windowsHide: true, timeout: 60000 },
  );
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
  const duration = Number(format.duration ?? v?.duration);
  if (
    !v ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !(v.width >= 2 && v.height >= 2)
  )
    throw Error("Invalid video or duration");
  if (duration > maxSeconds || v.width * v.height > maxPixels)
    throw Error("Input exceeds duration or pixel limit");
  const rotate = v.side_data_list?.some(
    (s) => Math.abs(s.rotation ?? 0) === 90,
  );
  const numeric = (raw?: string) => {
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const [num, den] = (v.avg_frame_rate ?? "").split("/").map(Number);
  const streamInfo = (s: Stream) => ({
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
      fps: den > 0 && num > 0 ? num / den : undefined,
    },
    sizeBytes: file.size,
    bitRate: numeric(format.bit_rate),
    encoder: format.tags?.encoder,
    format: format.format_name,
  };
}
export function ladder(width: number, height: number) {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n >= 2))
    throw Error("Invalid dimensions");
  const max = Math.min(1080, height, (1920 * height) / width);
  return [
    ...new Set(
      [240, 360, 480, 720, 1080].map(
        (h) => Math.floor(Math.min(h, max) / 2) * 2,
      ),
    ),
  ].map((h) => {
    const w = Math.floor((width * h) / height / 2) * 2;
    if (w < 2 || h < 2) throw Error("Unsupported aspect ratio");
    return {
      height: h,
      width: w,
      kbps: Math.max(320, Math.round(w * h * 0.0026)),
    };
  });
}
export interface Encryption {
  save(asset: string, keyId: string, key: Buffer): Promise<void>;
  uri(asset: string, keyId: string): string;
}
export interface Job extends Tools {
  /** H.264 constant rate factor. Higher values trade quality for size. */
  crf?: number;
  input: string;
  storage: Storage;
  assetId?: string;
  encryption?: Encryption;
}
async function encrypt(
  dir: string,
  playlist: string,
  key: Buffer,
  uri: string,
) {
  const lines = playlist.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].endsWith(".m4s")) continue;
    const file = join(dir, lines[i]),
      iv = randomBytes(16);
    const cipher = createCipheriv("aes-128-cbc", key, iv);
    await writeFile(
      file,
      Buffer.concat([cipher.update(await readFile(file)), cipher.final()]),
    );
    lines[i - 1] =
      '#EXT-X-KEY:METHOD=AES-128,URI="' +
      uri +
      '",IV=0x' +
      iv.toString("hex") +
      "\n" +
      lines[i - 1];
  }
  return lines.join("\n");
}
// RFC 8216 section 4.1. Measure muxed media after optional AES padding.
async function variantRates(dir: string, playlist: string) {
  const target = Number(playlist.match(/^#EXT-X-TARGETDURATION:(\d+)/m)?.[1]);
  const window: { bits: number; seconds: number }[] = [];
  let bits = 0,
    seconds = 0,
    peak = 0,
    windowDuration = 0;
  if (!(target >= 0)) throw Error("Invalid HLS target duration");
  for (const match of playlist.matchAll(
    /^#EXTINF:([\d.]+),[^\n]*\n(seg\d+\.m4s)\r?$/gm,
  )) {
    const duration = Number(match[1]);
    if (!(duration > 0)) throw Error("Invalid HLS segment duration");
    const size = (await stat(join(dir, match[2]))).size * 8;
    bits += size;
    seconds += duration;
    window.push({ bits: size, seconds: duration });
    windowDuration += duration;
    while (window.length && windowDuration > 1.5 * target + 1e-8)
      windowDuration -= window.shift()!.seconds;
    let span = 0,
      total = 0;
    for (let i = window.length - 1; i >= 0; i--) {
      span += window[i].seconds;
      total += window[i].bits;
      if (span >= 0.5 * target) peak = Math.max(peak, total / span);
    }
  }
  if (!seconds || !bits) throw Error("Missing HLS segment measurements");
  return {
    peak: Math.ceil(peak || bits / seconds),
    average: Math.round(bits / seconds),
  };
}
function validateJob(o: Omit<Job, "input">) {
  const crf = o.crf ?? 24;
  if (!Number.isInteger(crf) || crf < 18 || crf > 32)
    throw Error("Expected CRF 18–32");
  const asset = o.assetId ?? randomUUID();
  if (
    typeof asset !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      asset,
    )
  )
    throw Error("Expected asset UUID");
  return { asset, crf };
}

/** Pass the raw file stream after authentication, never multipart framing. */
export async function processUpload(
  o: Omit<Job, "input"> & {
    body: AsyncIterable<Uint8Array>;
    contentLength?: number;
    stagingRoot?: string;
  },
) {
  const { asset } = validateJob(o);
  const { maxBytes } = limits(o);
  const length = o.contentLength;
  if (
    length !== undefined &&
    (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes)
  )
    throw Error("Invalid upload length or input exceeds byte limit");
  o.signal?.throwIfAborted();
  const dir = await mkdtemp(
    join(o.stagingRoot ?? tmpdir(), "slimflux-upload-"),
  );
  const input = join(dir, "source");
  try {
    let count = 0;
    await pipeline(
      o.body,
      async function* (source) {
        for await (const chunk of source) {
          if (!(chunk instanceof Uint8Array))
            throw Error("Expected binary video data");
          count += chunk.byteLength;
          if (count > maxBytes || (length !== undefined && count > length))
            throw Error("Input exceeds byte limit or declared length");
          yield chunk;
        }
      },
      createWriteStream(input, { flags: "wx", mode: 0o600 }),
      { signal: o.signal },
    );
    if (!count || (length !== undefined && count !== length))
      throw Error("Incomplete upload");
    return await processVideo({ ...o, assetId: asset, input });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function processVideo(o: Job) {
  const { asset, crf } = validateJob(o);
  const meta = await probe(o.input, o),
    levels = ladder(meta.width, meta.height);
  const audio = meta.audioTracks[0];
  const language = audio?.language;
  const keyId = randomUUID(),
    key = randomBytes(16),
    uri = o.encryption?.uri(asset, keyId);
  if (o.encryption && (!uri || /["\r\n]/.test(uri)))
    throw Error("Invalid key URI");
  const temp = await mkdtemp(join(tmpdir(), "slimflux-"));
  let outputBytes = 0,
    objects = 0;
  const put = async (name: string) => {
    const { size } = await stat(join(temp, name));
    await o.storage.put(
      asset + "/" + name,
      join(temp, name),
      contentType(name),
      o.signal,
    );
    outputBytes += size;
    objects++;
  };
  try {
    let master = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n";
    for (const { height: h, width: w, kbps: b } of levels) {
      const dir = join(temp, String(h));
      await mkdir(dir);
      await run(
        mediaTools(o).ffmpeg,
        [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-xerror",
          "-n",
          "-protocol_whitelist",
          "file",
          "-f",
          meta.format.split(",")[0],
          "-threads",
          "2",
          "-i",
          resolve(o.input),
          "-map",
          "0:V:0",
          "-map",
          "0:a:0?",
          "-map_metadata",
          "-1",
          "-filter_threads",
          "1",
          "-vf",
          "scale=" + w + ":" + h + ",setsar=1",
          "-r:v",
          "30",
          "-fps_mode:v",
          "cfr",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-threads",
          "2",
          "-preset",
          "veryfast",
          "-crf",
          String(crf),
          "-maxrate",
          b + "k",
          "-bufsize",
          2 * b + "k",
          "-g",
          "120",
          "-sc_threshold",
          "0",
          "-force_key_frames",
          "expr:gte(t,n_forced*4)",
          "-c:a",
          "aac",
          "-b:a",
          "96k",
          "-ac",
          audio?.channels === 1 ? "1" : "2",
          ...(language && /^[a-z]{3}$/i.test(language)
            ? ["-metadata:s:a:0", "language=" + language]
            : []),
          "-f",
          "hls",
          "-hls_time",
          "4",
          "-hls_playlist_type",
          "vod",
          "-hls_flags",
          "independent_segments",
          "-hls_segment_type",
          "fmp4",
          "-hls_segment_filename",
          "seg%d.m4s",
          "index.m3u8",
        ],
        { cwd: dir, windowsHide: true, signal: o.signal, timeout: 6 * 3600000 },
      );
      const path = join(dir, "index.m3u8"),
        list = await readFile(path, "utf8");
      if (!list.includes("#EXT-X-ENDLIST") || !list.includes(".m4s"))
        throw Error("Incomplete HLS");
      if (uri) await writeFile(path, await encrypt(dir, list, key, uri));
      const rates = await variantRates(dir, list);
      for (const file of await readdir(dir))
        if (file !== "index.m3u8") await put(h + "/" + file);
      await put(h + "/index.m3u8");
      await rm(dir, { recursive: true, force: true });
      master +=
        "#EXT-X-STREAM-INF:BANDWIDTH=" +
        rates.peak +
        ",AVERAGE-BANDWIDTH=" +
        rates.average +
        ",FRAME-RATE=30.000" +
        ",RESOLUTION=" +
        w +
        "x" +
        h +
        "\n" +
        h +
        "/index.m3u8\n";
    }
    if (o.encryption) await o.encryption.save(asset, keyId, Buffer.from(key));
    await writeFile(join(temp, "master.m3u8"), master);
    await put("master.m3u8");
    return {
      assetId: asset,
      compression: {
        crf,
        inputBytes: meta.sizeBytes,
        outputBytes,
        objects,
        savedPercent: 100 * (1 - outputBytes / meta.sizeBytes),
      },
      manifest: asset + "/master.m3u8",
      keyId: uri ? keyId : undefined,
      meta,
      levels,
    };
  } finally {
    key.fill(0);
    await rm(temp, { recursive: true, force: true });
  }
}
