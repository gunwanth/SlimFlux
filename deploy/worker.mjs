import { createVideoWorker } from "@slimflux/video-server/queue";
import {
  local,
  processVideo,
  probe,
  ladder,
  doctor,
} from "@slimflux/video-server";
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
await doctor();
const worker = createVideoWorker(
  {
    connection: {
      host: process.env.REDIS_HOST || "127.0.0.1",
      port: Number(process.env.REDIS_PORT || 6379),
      password: process.env.REDIS_PASSWORD,
    },
    concurrency: Number(process.env.WORKER_CONCURRENCY || 1),
  },
  async ({ assetId }, progress, signal) => {
    const final = join(output, assetId);
    // A previous delivery may have committed just before the Redis acknowledgement.
    try {
      return JSON.parse(await readFile(join(final, "result.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const input = join(root, "input", assetId + ".mp4");
    if (!(await lstat(input)).isFile()) throw Error("Expected a staged MP4");
    const stage = await mkdtemp(join(output, ".processing-"));
    try {
      const disk = local(stage);
      let completed = 0;
      const { width, height } = await probe(input, { signal, limits });
      const count = ladder(width, height).length;
      await progress(5);
      const video = await processVideo({
        limits,
        crf,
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
          save: async (_a, k, bytes) =>
            writeFile(join(stage, k + ".key"), bytes, {
              mode: 0o600,
              flag: "wx",
            }),
        },
      });
      const result = {
        compression: video.compression,
        manifest: video.manifest,
        keyId: video.keyId,
        heights: video.levels.map((l) => l.height),
      };
      await writeFile(join(stage, "result.json"), JSON.stringify(result));
      signal?.throwIfAborted();
      await rename(stage, final);
      return result;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  },
);
worker.on("error", (e) => console.error("Redis worker", e.message));
worker.on("failed", (job, e) => console.error("Failed", job?.id, e.message));
worker.on("completed", (job) => console.log("Completed", job.id));
worker.on("progress", (job, p) => console.log(job.id, p));
await worker.waitUntilReady();
console.log("SlimFlux worker ready");
for (const sig of ["SIGTERM", "SIGINT"])
  process.once(sig, () =>
    worker.close().catch((e) => {
      console.error(e);
      process.exitCode = 1;
    }),
  );
