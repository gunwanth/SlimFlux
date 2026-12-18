// Keep native process execution at the public server boundary.
import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { limits, type Tools } from "./media/limits.js";
import { parseMetadata, type MediaMetadata } from "./media/metadata.js";
import {
  publish,
  type ProcessResult as PublishedVideo,
} from "./pipeline/publish.js";
import { validateJob, type Job } from "./pipeline/job.js";
import { stageUpload, type UploadJob } from "./pipeline/upload.js";
import type { Storage as StorageContract } from "./storage/types.js";
export interface Storage extends StorageContract {}
export { local, contentType } from "./storage/local.js";
export { appendUpload, uploadStatus } from "./pipeline/resume.js";
export { type Tools, DEFAULT_MAX_BYTES } from "./media/limits.js";
export { ladder } from "./media/ladder.js";
export type { Encryption } from "./hls/encryption.js";
export type { MediaMetadata };
export interface ProcessResult extends PublishedVideo {}
export type { UploadJob };
export type { Job } from "./pipeline/job.js";
let req: NodeRequire | undefined;
const load = () => (req ??= createRequire(__filename));
// Resolve each packaged binary only when its caller needs the default.
const encoder = (o: Tools): string =>
  o.ffmpeg ||
  process.env.FFMPEG_PATH ||
  load()("@seankit/ffmpeg").path ||
  "ffmpeg";
const inspector = (o: Tools): string =>
  o.ffprobe ||
  process.env.FFPROBE_PATH ||
  load()("@seankit/ffprobe").path ||
  "ffprobe";
let exec: typeof execFile.__promisify__ | undefined;
const run = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
) => (exec ??= promisify(execFile))(file, args, options);
export function mediaTools(o: Tools = {}) {
  return { ffmpeg: encoder(o), ffprobe: inspector(o) };
}
export async function doctor(o: Tools = {}) {
  const options = { windowsHide: true, timeout: 30000, signal: o.signal };
  const paths = mediaTools(o);
  // Keep peak native process count at one during cold starts and avoid a 4th process when banner is present.
  const enc = await run(paths.ffmpeg, ["-encoders"], options);
  const mux = await run(
    paths.ffmpeg,
    ["-hide_banner", "-h", "muxer=hls"],
    options,
  );
  const missing = [];
  if (!/\blibx264\b(?!-)/.test(enc.stdout)) missing.push("libx264");
  if (!/\saac\s/.test(enc.stdout)) missing.push("AAC");
  if (!/\bfmp4\b/.test(mux.stdout)) missing.push("fMP4 HLS");
  if (missing.length)
    throw Error(
      "FFmpeg did not report " +
        missing.join(", ") +
        " (encoder output " +
        enc.stdout.length +
        " chars, HLS output " +
        mux.stdout.length +
        " chars)",
    );
  const p = await run(paths.ffprobe, ["-version"], options);
  const banner = enc.stderr.split("\n")[0]?.trim() ?? "";
  const version = /^ffmpeg version\b/i.test(banner)
    ? banner
    : (await run(paths.ffmpeg, ["-version"], options)).stdout
        .split("\n")[0]
        .trim();
  return {
    platform: process.platform,
    arch: process.arch,
    paths,
    encoder: version,
    probe: p.stdout.split("\n")[0].trim(),
  };
}
export async function probe(
  input: string,
  o: Tools = {},
): Promise<MediaMetadata> {
  const policy = limits(o);
  const file = await stat(input);
  if (!file.isFile()) throw Error("Expected a file");
  if (file.size > policy.maxBytes) throw Error("Input exceeds byte limit");
  const { stdout } = await run(
    inspector(o),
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

  return parseMetadata(stdout, file.size, policy);
}
export async function processVideo(o: Job): Promise<ProcessResult> {
  const { asset, crf } = validateJob(o);
  const meta = await probe(o.input, o);
  return publish(o, asset, crf, meta, async (args, dir) => {
    await run(encoder(o), args, {
      cwd: dir,
      windowsHide: true,
      signal: o.signal,
      timeout: 6 * 3600000,
      maxBuffer: 16 * 1024 * 1024,
    });
  });
}
/** Raw stream after auth. */
export function processUpload(o: UploadJob): Promise<ProcessResult> {
  return stageUpload(o, processVideo);
}
