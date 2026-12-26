import assert from "node:assert/strict";
import { spawn, fork, execFileSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  access,
  mkdtemp,
  rm,
  writeFile,
  readFile,
  readdir,
  stat,
} from "node:fs/promises";
import { createServer } from "node:net";
import { createReadStream } from "node:fs";
import { enqueueReceivedUpload, receiveAndQueue } from "../deploy/upload.mjs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Redis from "ioredis";
import { mediaTools } from "@slimflux/video-server";
import {
  createVideoQueue,
  createVideoWorker,
} from "@slimflux/video-server/queue";

const binary = process.env.SLIMFLUX_REDIS_SERVER;
assert(binary, "Set SLIMFLUX_REDIS_SERVER to a local Redis server executable");
const host = "127.0.0.1",
  password = randomBytes(32).toString("hex");
const name = "slimflux-recovery-" + randomUUID();
const children = new Set(),
  connections = new Set(),
  clients = new Set();
const report = {};
await mkdir("results", { recursive: true });
const root = await mkdtemp(resolve("results/redis-run-"));
async function freePort() {
  const socket = createServer();
  socket.listen(0, host);
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((ok) => socket.close(ok));
  return port;
}
async function until(check, ms = 90000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw Error("Deadline exceeded in " + phase);
    await sleep(100);
  }
}
let phase = "startup";
function track(child) {
  children.add(child);
  child.on("exit", () => children.delete(child));
  child.on("error", () => children.delete(child));
  return child;
}
async function stop(child) {
  if (!children.has(child)) return;
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
}
function config(port) {
  return {
    name,
    connection: {
      host,
      port,
      password,
      connectTimeout: 3000,
      retryStrategy: () => null,
    },
  };
}
async function launch(id, port, upstream, sentinel = false) {
  const cwd = join(root, id);
  await mkdir(cwd, { recursive: true });
  const file =
    (sentinel
      ? [
          "bind " + host,
          "port " + port,
          "requirepass " + password,
          "sentinel monitor vod " + host + " " + upstream + " 2",
          "sentinel auth-pass vod " + password,
          "sentinel down-after-milliseconds vod 3000",
          "sentinel failover-timeout vod 15000",
        ]
      : [
          "bind " + host,
          "port " + port,
          "requirepass " + password,
          "masterauth " + password,
          "appendonly yes",
          "appendfsync everysec",
          'save ""',
          "maxmemory-policy noeviction",
          "repl-diskless-sync-delay 0",
          ...(upstream ? ["replicaof " + host + " " + upstream] : []),
        ]
    ).join("\n") + "\n";
  await writeFile(join(cwd, "redis.conf"), file, { mode: 0o600 });
  const child = track(
    spawn(
      resolve(binary),
      ["redis.conf", ...(sentinel ? ["--sentinel"] : [])],
      { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      log = (log + chunk).slice(-1600);
    });
  let client;
  await until(async () => {
    if (!children.has(child))
      throw Error("Redis exited " + log.replaceAll(password, "[redacted]"));
    client = new Redis({
      ...config(port).connection,
      lazyConnect: true,
      enableReadyCheck: false,
      retryStrategy: (n) => (n <= 4 ? 200 : null),
    });
    client.on("error", () => {});
    try {
      await client.connect();
      assert.equal(await client.ping(), "PONG");
      return true;
    } catch {
      client.disconnect();
      return false;
    }
  }, 25000);
  clients.add(client);
  return { child, client };
}
function queue(port) {
  const q = createVideoQueue(config(port));
  q.queue.on("error", () => {});
  connections.add(q);
  return q;
}
function worker(port, processor) {
  const w = createVideoWorker(
    { ...config(port), concurrency: 4, stalledInterval: 5000 },
    processor,
  );
  w.on("error", () => {});
  connections.add(w);
  return w;
}
async function close(c) {
  await c.close();
  connections.delete(c);
}
async function save(stage) {
  report[stage] = true;
  await writeFile(
    "results/redis-recovery.json",
    JSON.stringify(report, null, 2),
  );
  console.log("PASS", stage, JSON.stringify(report));
}
const result = ({ assetId }) => ({
  heights: [240],
  manifest: assetId + "/master.m3u8",
});
async function rapidUpload(media, port, startMedia) {
  phase = "rapid upload";
  const source = join(root, "rapid-source.mp4");
  const assetId = randomUUID();
  execFileSync(
    mediaTools().ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-t",
      "9",
      "-c:v",
      "libx264",
      "-threads",
      "2",
      "-preset",
      "ultrafast",
      source,
    ],
    { windowsHide: true },
  );
  const jobs = createVideoQueue({ connection: config(port).connection });
  connections.add(jobs);
  const totalBytes = (await stat(source)).size;
  const rootInput = join(media, "input");
  const received = [];
  const before = performance.now();
  const receipt = await receiveAndQueue({
    root: rootInput,
    assetId,
    totalBytes,
    body: createReadStream(source),
    enqueue: jobs.enqueue,
    onUploadProgress: (event) => received.push(event.receivedBytes),
  });
  const acknowledgeMs = Math.round(performance.now() - before);
  assert.deepEqual(receipt, { assetId, receivedBytes: totalBytes });
  assert.equal(received.at(-1), totalBytes);
  assert.equal((await jobs.status(assetId)).state, "waiting");
  await assert.rejects(access(join(media, "output", assetId)));
  await enqueueReceivedUpload({
    root: rootInput,
    assetId,
    enqueue: jobs.enqueue,
  });
  assert.equal(await jobs.queue.getWaitingCount(), 1);
  const encoder = startMedia();
  const processing = [];
  const start = performance.now();
  await until(async () => {
    const job = await jobs.status(assetId);
    if (job.state === "active") processing.push(job.progress);
    if (job.state !== "completed") return false;
    assert.equal(job.progress, 100);
    assert.equal(job.result.manifest, assetId + "/master.m3u8");
    await access(join(media, "output", assetId, "media", "master.m3u8"));
    report.rapidUploadTimings = {
      acknowledgeMs,
      bytes: totalBytes,
      processingMs: Math.round(performance.now() - start),
      progress: [...new Set(processing)],
      storedBytes: job.result.compression.outputBytes,
    };
    return true;
  });
  assert(processing.some((percent) => percent > 0 && percent < 100));
  await close(jobs);
  await stop(encoder);
  await save("rapidUpload");
}
try {
  const port = await freePort();
  const primary = await launch("primary", port);
  report.version = (await primary.client.info("server")).match(
    /redis_version:([^\r\n]+)/,
  )[1];
  const { virtualRedis } = await import("./virtual-redis.mjs");
  const secondClient = primary.client.duplicate();
  clients.add(secondClient);
  report.virtual = await virtualRedis(primary.client, secondClient, root);
  secondClient.disconnect();
  await save("virtualServices");
  const env = {
    ...process.env,
    SLIMFLUX_EVAL_REDIS_PORT: String(port),
    SLIMFLUX_EVAL_REDIS_PASSWORD: password,
    SLIMFLUX_EVAL_QUEUE: name,
  };
  phase = "duplicates";
  const load = track(
    fork(new URL("./redis.mjs", import.meta.url), [], {
      env,
      windowsHide: true,
    }),
  );
  await until(() => !children.has(load), 180000);
  assert.equal(load.exitCode, 0);
  await save("duplicatesAndRetry");
  phase = "encrypted deployment worker";
  const media = join(root, "media"),
    kek = join(root, "wrap.key");
  await mkdir(join(media, "input"), { recursive: true });
  await writeFile(kek, randomBytes(32), { mode: 0o600 });
  const mediaEnv = {
    ...env,
    MEDIA_ROOT: media,
    SLIMFLUX_VOLUME: "worker",
    SLIMFLUX_VOLUME_BYTES: "268435456",
    SLIMFLUX_JOB_BYTES: "134217728",
    REDIS_HOST: host,
    REDIS_PORT: String(port),
    REDIS_PASSWORD: password,
    SLIMFLUX_KEK_FILE: kek,
    SLIMFLUX_BATCH_SIZE: "2",
    WORKER_CONCURRENCY: "1",
  };
  const startMedia = () =>
    track(
      fork(new URL("../deploy/worker.mjs", import.meta.url), [], {
        env: mediaEnv,
        windowsHide: true,
      }),
    );
  const encoder = startMedia();
  const smoke = track(
    fork(new URL("../deploy/jobs.mjs", import.meta.url), ["smoke"], {
      env: mediaEnv,
      windowsHide: true,
    }),
  );
  await until(() => !children.has(smoke), 200000);
  assert.equal(smoke.exitCode, 0);
  await stop(encoder);
  const [asset] = await readdir(join(media, "output"));
  const dir = join(media, "output", asset);
  const record = JSON.parse(await readFile(join(dir, "result.json"), "utf8"));
  const key = join(dir, record.keyId + ".key");
  const expected = await readFile(key);
  const jobs = createVideoQueue({ connection: config(port).connection });
  connections.add(jobs);
  await (await jobs.queue.getJob(asset)).remove();
  await rm(key);
  await rm(join(media, "input", asset + ".mp4"));
  await jobs.enqueue(asset);
  const replay = startMedia();
  await until(async () => (await jobs.status(asset))?.state === "completed");
  assert.deepEqual(await readFile(key), expected);
  assert.equal((await jobs.status(asset)).result.keyId, record.keyId);
  await close(jobs);
  await stop(replay);
  await save("encryptedReplayWithoutSource");
  await rapidUpload(media, port, startMedia);
  phase = "worker death";
  const q = queue(port),
    job = randomUUID();
  await q.enqueue(job);
  const victim = track(
    fork(new URL("./claim.mjs", import.meta.url), [], {
      env,
      windowsHide: true,
    }),
  );
  let claimed;
  victim.once("message", (msg) => {
    claimed = msg.assetId;
  });
  await until(() => claimed, 30000);
  assert.equal(claimed, job);
  assert.equal((await q.status(job)).progress, 25);
  await stop(victim);
  const start = Date.now();
  let runs = 0,
    stalled = 0;
  const replacement = worker(port, async (task) => {
    runs++;
    return result(task);
  });
  replacement.on("stalled", () => stalled++);
  await until(async () => (await q.status(job))?.state === "completed", 125000);
  assert.equal(runs, 1);
  assert.equal(stalled, 1);
  report.stalledRecoveryMs = Date.now() - start;
  await close(replacement);
  await save("workerKilledAndRecovered");
  phase = "exhaust retries";
  const bad = randomUUID();
  let failures = 0;
  const broken = worker(port, async () => {
    failures++;
    throw Error("injected permanent failure");
  });
  await q.enqueue(bad);
  await until(async () => (await q.status(bad))?.state === "failed");
  assert.equal(failures, 3);
  assert.equal((await q.status(bad)).attempts, 3);
  await close(broken);
  report.failedAttempts = failures;
  await save("retryExhaustion");
  phase = "restart from AOF";
  const pending = Array.from({ length: 100 }, () => randomUUID());
  await Promise.all(pending.map((id) => q.enqueue(id)));
  const writer = await q.queue.getBackend().client;
  const synced = await writer.call("WAITAOF", "1", "0", "10000");
  assert.equal(synced[0], 1);
  await close(q);
  await stop(primary.child);
  const restarted = await launch("primary", port);
  const after = queue(port);
  assert.equal((await after.load(true)).waiting, 100);
  assert.equal((await after.status(job)).state, "completed");
  assert.equal((await after.status(bad)).state, "failed");
  await save("aofRestart");
  phase = "replica promotion";
  const secondaryPort = await freePort();
  const replica = await launch("replica", secondaryPort, port);
  await until(async () =>
    (await replica.client.info("replication")).includes(
      "master_link_status:up",
    ),
  );
  const extra = randomUUID();
  await after.enqueue(extra);
  const redis = await after.queue.getBackend().client;
  assert.equal(await redis.call("WAIT", "1", "10000"), 1);
  const loss = Date.now();
  await stop(restarted.child);
  await replica.client.call("REPLICAOF", "NO", "ONE");
  await until(async () =>
    (await replica.client.info("replication")).includes("role:master"),
  );
  const promoted = queue(secondaryPort);
  assert.equal((await promoted.load(true)).waiting, 101);
  report.manualPromotionMs = Date.now() - loss;
  const seen = new Set();
  const standby = worker(secondaryPort, async (task) => {
    assert(!seen.has(task.assetId));
    seen.add(task.assetId);
    return result(task);
  });
  await until(async () => (await promoted.load(true)).completed === 102);
  assert.deepEqual(seen, new Set([...pending, extra]));
  report.recoveredQueuedJobs = seen.size;
  await close(standby);
  await close(promoted);
  await save("manualFailover");
  phase = "Sentinel failover";
  const target = await freePort();
  const third = await launch("third", target, secondaryPort);
  await until(async () =>
    (await third.client.info("replication")).includes("master_link_status:up"),
  );
  const sentinels = [];
  for (let i = 0; i < 3; i++) {
    const sp = await freePort();
    const sentinel = await launch("sentinel" + i, sp, secondaryPort, true);
    sentinels.push({ ...sentinel, host, port: sp });
  }
  phase = "Sentinel discovery";
  const monitor = sentinels[0].client;
  await until(
    async () =>
      (await monitor.call("SENTINEL", "sentinels", "vod")).length === 2 &&
      (await monitor.call("SENTINEL", "replicas", "vod")).length === 1,
  );
  const sentinelConfig = {
    name: name + "-auto",
    connection: {
      sentinels: sentinels.map(({ host, port }) => ({ host, port })),
      name: "vod",
      password,
      sentinelPassword: password,
      connectTimeout: 3000,
    },
  };
  phase = "Sentinel producer";
  const automatic = createVideoQueue(sentinelConfig);
  automatic.queue.on("error", () => {});
  connections.add(automatic);
  const batch = Array.from({ length: 100 }, () => randomUUID());
  await Promise.all(batch.map((id) => automatic.enqueue(id)));
  assert.equal(
    await (
      await automatic.queue.getBackend().client
    ).call("WAIT", "1", "10000"),
    1,
  );
  phase = "Sentinel active worker";
  const done = new Set();
  let startedCount = 0;
  const autoWorker = createVideoWorker(
    {
      ...sentinelConfig,
      concurrency: 4,
      stalledInterval: 3000,
      lockDuration: 8000,
      maxStalledCount: 2,
    },
    async (task) => {
      startedCount++;
      await sleep(150);
      done.add(task.assetId);
      return result(task);
    },
  );
  autoWorker.on("error", () => {});
  connections.add(autoWorker);
  await until(() => startedCount >= 4 && done.size >= 1, 30000);
  phase = "Sentinel election";
  const promotedAt = Date.now();
  await stop(replica.child);
  await until(
    async () =>
      Number(
        (await monitor.call("SENTINEL", "get-master-addr-by-name", "vod"))[1],
      ) === target,
    45000,
  );
  report.electionMs = Date.now() - promotedAt;
  phase = "Sentinel reconnect";
  const post = randomUUID();
  await automatic.enqueue(post);
  report.producerReconnectMs = Date.now() - promotedAt;
  phase = "Sentinel consumer";
  await until(
    async () => (await automatic.load(true)).completed === 101,
    60000,
  );
  assert.deepEqual(done, new Set([...batch, post]));
  report.sentinelJobs = done.size;
  await close(autoWorker);
  await close(automatic);
  await save("sentinelFailover");
  phase = "multi-host worker failover";
  const media2 = join(root, "media-ha"),
    kek2 = join(root, "wrap-ha.key"),
    assetHa = randomUUID(),
    haQueueName = name + "-ha";
  await mkdir(join(media2, "input"), { recursive: true });
  await mkdir(join(media2, "output"), { recursive: true });
  await writeFile(kek2, randomBytes(32), { mode: 0o600 });
  execFileSync(
    mediaTools().ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=1280x720:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=400",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      join(media2, "input", assetHa + ".mp4"),
    ],
    { windowsHide: true },
  );
  const haEnv = {
    ...process.env,
    MEDIA_ROOT: media2,
    SLIMFLUX_QUEUE: haQueueName,
    REDIS_SENTINELS: sentinels.map((s) => s.host + ":" + s.port).join(","),
    REDIS_MASTER_NAME: "vod",
    REDIS_PASSWORD: password,
    REDIS_SENTINEL_PASSWORD: password,
    SLIMFLUX_VOLUME: "ha-vol",
    SLIMFLUX_VOLUME_BYTES: "134217728",
    SLIMFLUX_JOB_BYTES: "134217728",
    SLIMFLUX_VOLUME_LEASE_MS: "3000",
    SLIMFLUX_LOCK_DURATION_MS: "6000",
    SLIMFLUX_STALLED_INTERVAL_MS: "2000",
    SLIMFLUX_MAX_STALLED_COUNT: "2",
    SLIMFLUX_KEK_FILE: kek2,
    SLIMFLUX_BATCH_SIZE: "1",
    WORKER_CONCURRENCY: "1",
  };
  const haQueue = createVideoQueue({
    name: haQueueName,
    connection: sentinelConfig.connection,
  });
  haQueue.queue.on("error", () => {});
  connections.add(haQueue);
  const enqueueProc = track(
    fork(new URL("../deploy/jobs.mjs", import.meta.url), ["enqueue", assetHa], {
      env: haEnv,
      windowsHide: true,
    }),
  );
  await until(() => !children.has(enqueueProc), 30000);
  assert.equal(enqueueProc.exitCode, 0);
  const workerA = track(
    fork(new URL("../deploy/worker.mjs", import.meta.url), [], {
      env: haEnv,
      windowsHide: true,
    }),
  );
  await until(async () => {
    const s = await haQueue.status(assetHa);
    return (
      s?.state === "active" &&
      Number(s.progress) >= 5 &&
      (await third.client.exists("slimflux:volume:ha-vol")) === 1
    );
  }, 45000);
  await stop(workerA);
  assert.equal(await third.client.exists("slimflux:volume:ha-vol"), 1);
  assert.equal(
    (await readdir(join(media2, "output"))).some((f) =>
      f.startsWith(".processing-"),
    ),
    true,
  );
  const workerB = track(
    fork(new URL("../deploy/worker.mjs", import.meta.url), [], {
      env: { ...haEnv, SLIMFLUX_BATCH_SIZE: "4" },
      windowsHide: true,
    }),
  );
  await until(
    async () => (await haQueue.status(assetHa))?.state === "completed",
    120000,
  );
  const haStatus = await haQueue.status(assetHa);
  assert.equal(haStatus.state, "completed");
  assert.equal(await third.client.exists("slimflux:volume:ha-vol"), 0);
  const haOut = join(media2, "output", assetHa);
  const haResult = JSON.parse(
    await readFile(join(haOut, "result.json"), "utf8"),
  );
  assert.equal((await stat(join(haOut, haResult.keyId + ".key"))).size, 16);
  assert.equal(
    (await stat(join(haOut, "media", "master.m3u8"))).isFile(),
    true,
  );
  await close(haQueue);
  await stop(workerB);
  await save("multiHostWorkerFailover");
} catch (error) {
  console.error(phase, error.stack.replaceAll(password, "[redacted]"));
  process.exitCode = 1;
} finally {
  await Promise.allSettled([...connections].map((c) => c.close()));
  for (const c of clients) c.disconnect();
  await Promise.all([...children].map(stop));
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 500,
  });
}
