import { reserveVolume } from "./reservations.mjs";
import { workerMetrics } from "./metrics.mjs";
import { backupKey, committed } from "./recovery.mjs";
import { createVideoWorker } from "@slimflux/video-server/queue";
import { local, processVideo, doctor } from "@slimflux/video-server";
import {
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import { join } from "node:path";
const root = process.env.MEDIA_ROOT || "/data";
const output = join(root, "output");
const limits = {
  maxBytes: Number(process.env.SLIMFLUX_MAX_BYTES ?? 107374182400),
};
const volume = process.env.SLIMFLUX_VOLUME;
const budget = {
  volume,
  root: output,
  limit: Number(process.env.SLIMFLUX_VOLUME_BYTES),
  bytes: Number(process.env.SLIMFLUX_JOB_BYTES),
};
if (
  [
    volume,
    process.env.SLIMFLUX_VOLUME_BYTES,
    process.env.SLIMFLUX_JOB_BYTES,
  ].some((v) => v !== undefined) &&
  (!volume ||
    ![budget.limit, budget.bytes].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    budget.bytes > budget.limit)
)
  throw Error("Invalid volume reservation settings");
const encoder = process.env.SLIMFLUX_ENCODER ?? "libx264";
if (!["h264_qsv", "libx264"].includes(encoder))
  throw Error("Invalid SLIMFLUX_ENCODER");
const crf = Number(process.env.SLIMFLUX_CRF ?? 24);
if (
  !Number.isSafeInteger(limits.maxBytes) ||
  limits.maxBytes < 1 ||
  !Number.isInteger(crf) ||
  crf < 18 ||
  crf > 32
)
  throw Error("Invalid SLIMFLUX_MAX_BYTES or SLIMFLUX_CRF");
await mkdir(output, { recursive: true });
const master = process.env.SLIMFLUX_KEK_FILE
  ? await readFile(process.env.SLIMFLUX_KEK_FILE)
  : undefined;
if (master && master.length !== 32)
  throw Error("Expected a 32-byte wrapping key");
await doctor();
const metrics = workerMetrics({
  waitMs: Number(process.env.SLIMFLUX_WAIT_ALERT_MS ?? 60000),
  runMs: Number(process.env.SLIMFLUX_RUN_ALERT_MS ?? 900000),
});
const worker = createVideoWorker(
  {
    connection: {
      host: process.env.REDIS_HOST || "127.0.0.1",
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD,
    },
    concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
    stalledInterval: Number(process.env.SLIMFLUX_STALLED_INTERVAL_MS ?? 30000),
  },
  async ({ assetId }, progress, signal) => {
    const final = join(output, assetId);
    // A previous delivery may have committed just before the Redis acknowledgement.
    const previous = await committed(output, assetId, master);
    if (previous) return previous;
    const input = join(root, "input", assetId + ".mp4");
    if (!(await lstat(input)).isFile()) throw Error("Expected a staged MP4");
    const release = volume
      ? await reserveVolume(await worker.client, budget)
      : undefined;
    let stage;
    try {
      stage = await mkdtemp(join(output, ".processing-"));
      const disk = local(stage);
      let completed = 0;
      let count = 1;
      await progress(5);
      const video = await processVideo({
        limits,
        stagingRoot: volume ? stage : undefined,
        onPlan(n) {
          count = n;
        },
        batchSize: Number(process.env.SLIMFLUX_BATCH_SIZE ?? 1),
        ...(encoder === "h264_qsv" ? { encoder } : { crf }),
        assetId,
        input,
        signal,
        storage: {
          async put(key, file, type, s) {
            const relative = key.slice(assetId.length + 1);
            await disk.put("media/" + relative, file, type, s);
            if (relative.endsWith("/index.m3u8"))
              await progress(5 + Math.floor((90 * ++completed) / count));
          },
        },
        encryption: {
          uri: (a, k) => "/keys/" + a + "/" + k,
          save: async (_a, k, bytes) => {
            const file = join(stage, k + ".key");
            try {
              if (master)
                await backupKey(file + ".sealed", master, assetId, k, bytes);
              await writeFile(file, bytes, {
                mode: 0o600,
                flag: "wx",
                flush: true,
              });
            } finally {
              bytes.fill(0);
            }
          },
        },
      });
      const result = {
        compression: video.compression,
        manifest: video.manifest,
        keyId: video.keyId,
        heights: video.levels.map((l) => l.height),
      };
      await writeFile(join(stage, "result.json"), JSON.stringify(result), {
        flush: true,
      });
      signal?.throwIfAborted();
      try {
        await rename(stage, final);
      } catch (e) {
        const winner = await committed(output, assetId, master);
        if (winner) return winner;
        throw e;
      }
      return result;
    } finally {
      if (stage) await rm(stage, { recursive: true, force: true });
      await release?.();
    }
  },
);
worker.on("error", () => metrics("redis_error"));
worker.on("failed", (job) => metrics("failed", job));
worker.on("completed", (job) => metrics("completed", job));
worker.on("stalled", () => metrics("stalled"));
await worker.waitUntilReady();
console.log("SlimFlux worker ready");
for (const sig of ["SIGTERM", "SIGINT"])
  process.once(sig, () =>
    worker.close().catch((e) => {
      console.error(e);
      process.exitCode = 1;
    }),
  );
