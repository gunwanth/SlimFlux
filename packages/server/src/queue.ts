import type { ConnectionOptions } from "bullmq";
import { createRequire } from "node:module";
import { fail } from "./pipeline/runtime.js";
let req: NodeRequire | undefined;
const bull = (): typeof import("bullmq") => {
  try {
    return (req ??= createRequire(__filename))("bullmq");
  } catch (cause) {
    throw fail("PEER_DEPENDENCY_MISSING", "Missing bullmq", false, cause);
  }
};

export interface QueueConfig {
  connection: ConnectionOptions;
  name?: string;
}
export type VideoTask = { assetId: string };
export type VideoResult = {
  compression?: import("./index.js").ProcessResult["compression"];
  manifest: string;
  keyId?: string;
  heights: number[];
};
export type Processor = (
  task: VideoTask,
  progress: (percent: number) => Promise<void>,
  signal?: AbortSignal,
) => Promise<VideoResult>;
const defaultName = "slimflux-vod";
function validate(id: string) {
  if (
    typeof id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      id,
    )
  )
    throw new (bull().UnrecoverableError)("Expected a lowercase asset UUID");
}
export function createVideoQueue({
  connection,
  name = defaultName,
}: QueueConfig) {
  const { Queue } = bull();
  const queue = new Queue<VideoTask, VideoResult, "transcode">(name, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { age: 86400, count: 1000 },
      removeOnFail: { age: 604800, count: 500 },
    },
  });
  async function readStatus(assetId: string) {
    let job = await queue.getJob(assetId);
    if (!job) return null;
    const state = await job.getState();
    // A worker can finish between the two Redis reads.
    if (state === "completed" && job.returnvalue == null) {
      job = await queue.getJob(assetId);
      if (!job) return null;
    }
    return {
      assetId,
      state,
      progress: job.progress,
      attempts: job.attemptsMade,
      result: state === "completed" ? job.returnvalue : undefined,
    };
  }
  const pending = new Map<string, ReturnType<typeof readStatus>>();
  return {
    queue,
    async enqueue(assetId: string) {
      validate(assetId);
      await queue.add("transcode", { assetId }, { jobId: assetId });
      return assetId;
    },
    async status(assetId: string) {
      validate(assetId);
      const active = pending.get(assetId);
      if (active) return active;
      const task = readStatus(assetId);
      pending.set(assetId, task);
      try {
        return await task;
      } finally {
        pending.delete(assetId);
      }
    },
    // A short shared snapshot bounds Redis polling from multiple dashboards.
    async load(fresh = false): Promise<Record<string, number>> {
      const client = await queue.getBackend().client;
      const key = queue.toKey("load-snapshot");
      const cached = fresh ? null : await client.get(key);
      if (cached) return JSON.parse(cached);
      const counts = await queue.getJobCounts(
        "waiting",
        "active",
        "delayed",
        "completed",
        "failed",
      );
      await client.set(key, JSON.stringify(counts), { PX: 1000 });
      return counts;
    },
    close: () => queue.close(),
  };
}

export function createVideoWorker(
  {
    connection,
    name = defaultName,
    concurrency = 1,
    stalledInterval = 30000,
    lockDuration = 30000,
    maxStalledCount = 2,
  }: QueueConfig & {
    concurrency?: number;
    stalledInterval?: number;
    lockDuration?: number;
    maxStalledCount?: number;
  },
  process: Processor,
) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1)
    throw fail("INVALID_QUEUE_CONFIG", "Invalid worker concurrency");
  if (
    !Number.isSafeInteger(stalledInterval) ||
    stalledInterval < 1000 ||
    stalledInterval > 3600000
  )
    throw fail("INVALID_QUEUE_CONFIG", "Invalid stalled job check interval");
  if (
    !Number.isSafeInteger(lockDuration) ||
    lockDuration < 5000 ||
    lockDuration > 3600000
  )
    throw fail("INVALID_QUEUE_CONFIG", "Invalid worker lock duration");
  if (
    !Number.isSafeInteger(maxStalledCount) ||
    maxStalledCount < 1 ||
    maxStalledCount > 10
  )
    throw fail("INVALID_QUEUE_CONFIG", "Invalid max stalled count");
  const { Worker, UnrecoverableError } = bull();
  return new Worker<VideoTask, VideoResult, "transcode">(
    name,
    async (job, _token, signal) => {
      validate(job.data?.assetId);
      if (job.name !== "transcode" || job.data.assetId !== job.id)
        throw new UnrecoverableError("Invalid video job");
      const progress = async (percent: number) => {
        if (!Number.isInteger(percent) || percent < 0 || percent > 100)
          throw fail("INVALID_QUEUE_CONFIG", "Progress must be 0–100");
        await job.updateProgress(percent);
      };
      await progress(0);
      const result = await process(
        { assetId: job.data.assetId },
        progress,
        signal,
      );
      await progress(100);
      // Never serialize arbitrary processor state or encryption keys into Redis.
      return {
        manifest: result.manifest,
        ...(result.compression && {
          compression: {
            inputBytes: result.compression.inputBytes,
            outputBytes: result.compression.outputBytes,
            savedPercent: result.compression.savedPercent,
            crf: result.compression.crf,
            objects: result.compression.objects,
          },
        }),
        heights: result.heights,
        keyId: result.keyId,
      };
    },
    { connection, concurrency, stalledInterval, lockDuration, maxStalledCount },
  );
}
