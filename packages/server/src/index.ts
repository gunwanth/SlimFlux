// Keep native process execution at the public server boundary.
import {
  execFile,
  type ExecFileOptionsWithStringEncoding,
} from "node:child_process";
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
import { fail } from "./pipeline/runtime.js";
import { stageUpload, type UploadJob } from "./pipeline/upload.js";
import type { Storage as StorageContract } from "./storage/types.js";
export interface Storage extends StorageContract {}
export { local, contentType } from "./storage/local.js";
export { recoverUploads, scheduleCleanup } from "./pipeline/recover.js";
export { appendUpload, uploadStatus } from "./pipeline/resume.js";
export { type Tools, DEFAULT_MAX_BYTES } from "./media/limits.js";
export { ladder } from "./media/ladder.js";
export type { Encryption } from "./hls/encryption.js";
export type { MediaMetadata };
export interface ProcessResult extends PublishedVideo {}
export type { UploadJob };
export type { Job, Progress, Resources } from "./pipeline/job.js";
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
  const call = (file: string, args: readonly string[]) =>
    run(file, args, options).catch((cause) => {
      o.signal?.throwIfAborted();
      if ((cause as NodeJS.ErrnoException).code === "ENOENT")
        throw fail("ENCODER_UNAVAILABLE", "Encoder unavailable", false, cause);
      throw cause;
    });
  // Keep peak native process count at one during cold starts and avoid a 4th process when banner is present.
  const enc = await call(paths.ffmpeg, ["-encoders"]);
  const mux = await call(paths.ffmpeg, ["-hide_banner", "-h", "muxer=hls"]);
  const missing = [];
  if (!/\blibx264\b(?!-)/.test(enc.stdout)) missing.push("libx264");
  if (!/\saac\s/.test(enc.stdout)) missing.push("AAC");
  if (!/\bfmp4\b/.test(mux.stdout)) missing.push("fMP4 HLS");
  if (missing.length)
    throw fail(
      "ENCODER_UNAVAILABLE",
      "FFmpeg did not report " +
        missing.join(", ") +
        " (encoder output " +
        enc.stdout.length +
        " chars, HLS output " +
        mux.stdout.length +
        " chars)",
    );
  const p = await call(paths.ffprobe, ["-version"]);
  const banner = enc.stderr.split("\n")[0]?.trim() ?? "";
  const version = /^ffmpeg version\b/i.test(banner)
    ? banner
    : (await call(paths.ffmpeg, ["-version"])).stdout.split("\n")[0].trim();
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
  const file = await stat(input).catch((cause) => {
    throw Object.assign(Error("Input unavailable", { cause }), {
      code: cause.code === "ENOENT" ? "INPUT_NOT_FOUND" : "INPUT_UNREADABLE",
      retryable: false,
    });
  });
  if (!file.isFile())
    throw Object.assign(Error("Expected a file"), {
      code: "INPUT_UNREADABLE",
      retryable: false,
    });
  if (file.size > policy.maxBytes)
    throw Object.assign(Error("Input exceeds byte limit"), {
      code: "UPLOAD_LIMIT_EXCEEDED",
      retryable: false,
    });
  try {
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
  } catch (cause) {
    o.signal?.throwIfAborted();
    if (
      cause instanceof Error &&
      "code" in cause &&
      (cause.code === "INVALID_MEDIA" || cause.code === "MEDIA_LIMIT_EXCEEDED")
    )
      throw cause;
    throw Object.assign(Error("Media probe failed", { cause }), {
      code: "PROBE_FAILED",
      retryable: false,
    });
  }
}
export async function processVideo(o: Job): Promise<ProcessResult> {
  const { asset, crf } = validateJob(o);
  const started = Date.now();
  let last = -1;
  function report(
    stage: import("./pipeline/job.js").Progress["stage"],
    value: number,
  ) {
    const percent = Math.floor(value);
    if (percent <= last) return;
    last = percent;
    try {
      o.onProgress?.({
        stage,
        percent,
        estimatedSeconds: percent
          ? Math.ceil(
              ((Date.now() - started) * (100 - percent)) / percent / 1000,
            )
          : undefined,
      });
    } catch {
      /* observers cannot roll back media */
    }
  }
  report("probe", 0);
  const meta = await probe(o.input, o);
  let hardware = false;
  if (
    o.hardwareAcceleration === "auto" &&
    o.crf === undefined &&
    (!o.preset || o.preset === "balanced")
  ) {
    try {
      await run(
        encoder(o),
        [
          "-nostdin",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "color=size=320x240",
          "-frames:v",
          "1",
          "-pix_fmt",
          "nv12",
          "-c:v",
          "h264_qsv",
          "-f",
          "null",
          "-",
        ],
        { windowsHide: true, signal: o.signal, timeout: 15000 },
      );
      hardware = true;
    } catch {
      o.signal?.throwIfAborted();
    }
  }
  const result = await publish(
    o,
    asset,
    crf,
    meta,
    hardware,
    report,
    async (args, dir, tick) => {
      const task = run(
        encoder(o),
        o.onProgress ? ["-progress", "pipe:1", ...args] : args,
        {
          cwd: dir,
          signal: o.signal,
          windowsHide: true,
          timeout: 6 * 3600000,
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      let tail = "";
      if (o.onProgress)
        task.child.stdout?.on("data", (chunk) => {
          const lines = (tail + chunk).split("\n");
          tail = lines.pop()!;
          for (const line of lines)
            if (line.startsWith("out_time_us=")) {
              const fraction = Number(line.slice(12)) / (meta.duration * 1e6);
              if (fraction > 0) tick(Math.min(1, fraction));
            }
        });
      try {
        await task;
      } catch (cause) {
        o.signal?.throwIfAborted();
        const missing = (cause as NodeJS.ErrnoException).code === "ENOENT";
        throw Object.assign(
          Error(missing ? "Encoder unavailable" : "Transcode failed", {
            cause,
          }),
          {
            code: missing ? "ENCODER_UNAVAILABLE" : "TRANSCODE_FAILED",
            retryable: false,
          },
        );
      }
    },
  );
  report("complete", 100);
  return result;
}
/** Raw stream after auth. */
export function processUpload(o: UploadJob): Promise<ProcessResult> {
  return stageUpload(o, processVideo);
}
