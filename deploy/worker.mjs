import { redisConnection, reserveVolume } from "./reservations.mjs";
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
import { constants, setPriority } from "node:os";

const threads = Number(process.env.SLIMFLUX_FFMPEG_THREADS ?? 1);
if (!Number.isInteger(threads) || threads < 1 || threads > 32)
  throw Error("Invalid SLIMFLUX_FFMPEG_THREADS");
// Keep encoding behind the HTTP and browser processes on shared hosts.
setPriority(constants.priority.PRIORITY_LOW);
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
  leaseMs: Number(process.env.SLIMFLUX_VOLUME_LEASE_MS ?? 60000),
};
if (
  [
    volume,
    process.env.SLIMFLUX_VOLUME_BYTES,
    process.env.SLIMFLUX_JOB_BYTES,
    process.env.SLIMFLUX_VOLUME_LEASE_MS,
  ].some((v) => v !== undefined) &&
  (!volume ||
    ![budget.limit, budget.bytes, budget.leaseMs].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    budget.bytes > budget.limit ||
    budget.leaseMs < 1000 ||
    budget.leaseMs > 3600000)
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
const queueName = process.env.SLIMFLUX_QUEUE?.trim();
const connection = redisConnection(process.env);
const worker = createVideoWorker(
  {
    ...(queueName ? { name: queueName } : {}),
    connection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
    stalledInterval: Number(process.env.SLIMFLUX_STALLED_INTERVAL_MS ?? 30000),
    lockDuration: Number(process.env.SLIMFLUX_LOCK_DURATION_MS ?? 30000),
    maxStalledCount: Number(process.env.SLIMFLUX_MAX_STALLED_COUNT ?? 2),
  },
  async ({ assetId }, progress, signal) => {
    const final = join(output, assetId);
    // A previous delivery may have committed just before the Redis acknowledgement.
    const previous = await committed(output, assetId, master);
    if (previous) return previous;
    const input = join(root, "input", assetId + ".mp4");
    if (!(await lstat(input)).isFile()) throw Error("Expected a staged MP4");
    const leaseAbort = new AbortController();
    const jobSignal = signal
      ? AbortSignal.any([signal, leaseAbort.signal])
      : leaseAbort.signal;
    const release = volume
      ? await reserveVolume(await worker.getBackend().client, {
          ...budget,
          onLost: () => leaseAbort.abort(Error("Volume lease lost")),
        })
      : undefined;
    let stage;
    try {
      stage = await mkdtemp(join(output, ".processing-"));
      const disk = local(stage);
      await progress(5);
      let last = 5;
      let updates = Promise.resolve();
      const notify = ({ percent }) => {
        const next = 5 + Math.floor(percent * 0.9);
        if (next - last < 3 && next !== 95) return;
        if (next <= last) return;
        last = next;
        updates = updates
          .then(() => progress(next))
          .catch(() => metrics("redis_error"));
      };
      const video = await processVideo({
        limits,
        stagingRoot: volume ? stage : undefined,
        onProgress: notify,
        resources: { threads },
        batchSize: Number(process.env.SLIMFLUX_BATCH_SIZE ?? 1),
        ...(encoder === "h264_qsv" ? { encoder } : { crf }),
        assetId,
        input,
        signal: jobSignal,
        storage: {
          async put(key, file, type, s) {
            const relative = key.slice(assetId.length + 1);
            await disk.put("media/" + relative, file, type, s);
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
      }).finally(() => updates);
      const result = {
        compression: video.compression,
        manifest: video.manifest,
        keyId: video.keyId,
        heights: video.levels.map((l) => l.height),
      };
      await writeFile(join(stage, "result.json"), JSON.stringify(result), {
        flush: true,
      });
      jobSignal.throwIfAborted();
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
      await release?.().catch(() => {});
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
