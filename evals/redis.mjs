import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import {
  createVideoQueue,
  createVideoWorker,
} from "@slimflux/video-server/queue";
import { checkLimiter } from "./limiter.mjs";

// Only use an isolated loopback instance. Never select the application's queue.
const port = Number(process.env.SLIMFLUX_EVAL_REDIS_PORT);
assert(
  Number.isInteger(port) && port > 1023 && port <= 65535,
  "Set SLIMFLUX_EVAL_REDIS_PORT to an isolated Redis port",
);
const name = "slimflux-eval-" + randomUUID();
const connection = {
  host: "127.0.0.1",
  port,
  password: process.env.SLIMFLUX_EVAL_REDIS_PASSWORD,
  connectTimeout: 2500,
  retryStrategy: () => null,
};
const config = { name, connection };
const queue = createVideoQueue(config);
queue.queue.on("error", () => {});
const result = {};
let worker;
try {
  const client = await queue.queue.getBackend().client;
  const other = createVideoQueue(config);
  other.queue.on("error", () => {});
  try {
    Object.assign(
      result,
      await checkLimiter(client, await other.queue.getBackend().client, name),
    );
  } finally {
    await other.close();
  }
  const ids = Array.from({ length: 100 }, () => randomUUID());
  await Promise.all(
    Array.from({ length: 1000 }, (_, i) => queue.enqueue(ids[i % ids.length])),
  );
  assert.equal((await queue.load(true)).waiting, 100);
  const jobs = new Set();
  let calls = 0;
  const processTask = async ({ assetId }) => {
    calls++;
    if (jobs.has(assetId)) throw Error("Unexpected duplicate");
    jobs.add(assetId);
    return { heights: [240], manifest: assetId + "/master.m3u8" };
  };
  const start = (processor) => {
    const w = createVideoWorker({ ...config, concurrency: 4 }, processor);
    w.on("error", () => {});
    return w;
  };
  // Exercise a retryable exception followed by an orderly worker restart.
  let crashed = false;
  worker = start(async (task) => {
    if (!crashed) {
      crashed = true;
      throw Error("injected retry");
    }
    return processTask(task);
  });
  async function waitFor(predicate) {
    const deadline = Date.now() + 60000;
    while (!(await predicate())) {
      if (Date.now() >= deadline) throw Error("Queue deadline exceeded");
      await sleep(50);
    }
  }
  await waitFor(() => crashed);
  await worker.close();
  worker = start(processTask);
  await waitFor(async () => (await queue.load(true)).completed === 100);
  assert.equal(jobs.size, 100);
  assert.equal(calls, 100);
  await queue.enqueue(ids[0]);
  assert.equal((await queue.load(true)).completed, 100);
  const attempts = await Promise.all(
    ids.map(async (id) => (await queue.status(id)).attempts),
  );
  assert.equal(attempts.filter((n) => n === 2).length, 1);
  Object.assign(result, {
    submissions: 1000,
    completed: jobs.size,
    retries: 1,
    workerRestart: true,
  });
  await client.del(queue.queue.toKey("load-snapshot"));
  await mkdir("results", { recursive: true });
  await writeFile("results/redis.json", JSON.stringify(result, null, 2));
  console.log(result);
} finally {
  await worker?.close();
  await queue.close();
}
