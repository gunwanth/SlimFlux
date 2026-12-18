import { workerMetrics } from "../deploy/metrics.mjs";
import { publications } from "../deploy/publication.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  readFile,
  writeFile,
  rm,
  mkdir,
  mkdtemp,
  readdir,
} from "node:fs/promises";
import {
  uploadStatus,
  appendUpload,
  processUpload,
  local,
} from "@slimflux/video-server";
import { redisRateLimit } from "@slimflux/video-auth/redis";
import { backupKey, committed } from "../deploy/recovery.mjs";
import { redisConnection } from "../deploy/reservations.mjs";

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "slimflux-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("admission before consumption and resume across competing writers", async (t) => {
  const root = await scratch(t),
    assetId = randomUUID();
  let consumed = false;
  await assert.rejects(
    processUpload({
      stagingRoot: root,
      body: (async function* () {
        consumed = true;
        yield Buffer.of(1);
      })(),
      storage: local(root),
      contentLength: 1,
      diskHeadroom: Number.MAX_SAFE_INTEGER,
    }),
    /Insufficient/,
  );
  assert.equal(consumed, false);
  const chunk = Buffer.alloc(65536, 37);
  const cfg = { root, assetId, offset: 0, chunk, total: chunk.length * 3 };
  await assert.rejects(appendUpload({ ...cfg, assetId: "../x" }));
  await assert.rejects(appendUpload({ ...cfg, total: 100 * 1024 ** 3 + 1 }));
  assert.equal(await uploadStatus(root, assetId), null);
  const race = await Promise.allSettled(
    Array.from({ length: 16 }, () => appendUpload(cfg)),
  );
  assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
  assert.deepEqual(await uploadStatus(root, assetId), {
    offset: chunk.length,
    total: cfg.total,
    complete: false,
  });
  await assert.rejects(appendUpload(cfg), /offset/);
  await assert.rejects(
    appendUpload({ ...cfg, offset: chunk.length, total: cfg.total + 1 }),
    /length/,
  );
  const next = await appendUpload({ ...cfg, offset: chunk.length });
  const { input } = await appendUpload({ ...cfg, offset: next.offset });
  assert.deepEqual(await uploadStatus(root, assetId), {
    offset: cfg.total,
    total: cfg.total,
    complete: true,
  });
  assert.deepEqual(await readFile(input), Buffer.concat([chunk, chunk, chunk]));
  await assert.rejects(appendUpload(cfg), /completed/);
  assert.deepEqual(await readdir(root), [assetId + ".mp4"]);
});
test("uncommitted local output stays private and a racing commit preserves the winner", async (t) => {
  const root = await scratch(t),
    store = local(root),
    asset = randomUUID(),
    file = join(root, "in");
  await writeFile(file, "data");
  const a = await store.begin(asset),
    b = await store.begin(asset);
  for (const tx of [a, b])
    await tx.store.put(asset + "/master.m3u8", file, "video");
  await assert.rejects(readFile(join(root, asset, "master.m3u8")), {
    code: "ENOENT",
  });
  await a.commit();
  await assert.rejects(b.commit());
  await Promise.all([a.cleanup(), b.cleanup()]);
  assert.equal((await readdir(root)).length, 2);
  await assert.rejects(store.begin(asset));
});
test("worker redelivery restores a missing key and rejects wrong wrapping keys", async (t) => {
  const root = await scratch(t),
    asset = randomUUID(),
    id = randomUUID(),
    dir = join(root, asset),
    k = randomBytes(16),
    master = randomBytes(32);
  const result = { keyId: id, manifest: asset + "/master.m3u8" };
  await mkdir(join(dir, "media"), { recursive: true });
  await writeFile(join(dir, "media", "master.m3u8"), "#EXTM3U");
  await writeFile(join(dir, "result.json"), JSON.stringify(result));
  const path = join(dir, id + ".key");
  await backupKey(path + ".sealed", master, asset, id, k);
  await assert.rejects(committed(root, asset, randomBytes(32)));
  await assert.rejects(committed(root, asset));
  assert.deepEqual(await committed(root, asset, master), result);
  assert.deepEqual(await readFile(path), k);
  await writeFile(path, randomBytes(16));
  await assert.rejects(committed(root, asset, master), /mismatch/);
});
test("Redis guard fails closed on unavailable backend", async () => {
  const guard = redisRateLimit({
    command: async () => {
      throw Error("offline");
    },
    clientKey: () => "trusted",
  });
  assert.equal(
    (await guard(new Request("https://localhost"), assert.fail)).status,
    503,
  );
});

test("version journal reaps only uncommitted attempts, including after restart", async (t) => {
  const root = await scratch(t),
    objects = new Set(),
    asset = randomUUID();
  const config = [
    root,
    {
      async put(key) {
        objects.add(key);
      },
    },
    async (prefix) => {
      for (const key of objects)
        if (key.startsWith(prefix)) objects.delete(key);
    },
  ];
  const a = publications(...config);
  const key = asset + "/master.m3u8";
  const tx = await a.storage.begin(asset),
    orphan = await a.storage.begin(asset);
  await tx.store.put(key);
  await orphan.store.put(key);
  await assert.rejects(a.resolve(key));
  await tx.commit();
  await assert.rejects(orphan.commit());
  const b = publications(...config);
  await b.recoverOffline();
  assert.deepEqual([...objects], [await b.resolve(key)]);
  await assert.rejects(b.storage.begin(asset));
});
test("worker metrics emit bounded, redacted failure and latency alerts", () => {
  let last;
  const metrics = workerMetrics({
    emit: (s) => (last = JSON.parse(s)),
    now: () => 1000,
    waitMs: 100,
    runMs: 500,
  });
  for (let i = 0; i < 1000; i++)
    metrics("completed", {
      processedOn: 900,
      timestamp: 899,
      data: { password: "not-for-logs" },
    });
  assert.equal(last.alert, false);
  assert.equal(last.samples, 256);
  assert.equal(last.p95ProcessingMs, 100);
  assert(!JSON.stringify(last).includes("not-for-logs"));
  metrics("failed", { processedOn: 300, timestamp: 100 });
  assert.deepEqual(last.reasons, ["failed", "queue_wait", "processing_time"]);
});

test("status waits briefly for a concurrent upload lock", async (t) => {
  const root = await scratch(t),
    asset = randomUUID(),
    lock = join(root, asset + ".lock");
  await mkdir(lock);
  const pending = uploadStatus(root, asset);
  await new Promise((r) => setTimeout(r, 35));
  await rm(lock, { recursive: true });
  assert.equal(await pending, null);
});

test("Redis does not replay ambiguous script errors", async () => {
  const calls = [];
  const guard = redisRateLimit({
    clientKey: () => "known",
    command: async (cmd, sha) => {
      calls.push(cmd);
      assert.match(sha, /^[a-f0-9]{40}$/);
      throw Error("network timeout");
    },
  });
  assert.equal(
    (await guard(new Request("https://localhost"), assert.fail)).status,
    503,
  );
  assert.deepEqual(calls, ["EVALSHA"]);
});
test("unsupported encoder combinations are rejected before upload", async () => {
  for (const options of [
    { encoder: "untrusted" },
    { encoder: "h264_qsv", crf: 24 },
  ]) {
    await assert.rejects(
      processUpload({ ...options, body: [], storage: local(".") }),
      /Invalid encoder/,
    );
  }
});

test("redisConnection parses single-host, Sentinel, and TLS configs", () => {
  assert.deepEqual(redisConnection({}), {
    host: "127.0.0.1",
    port: 6379,
    password: undefined,
  });
  assert.deepEqual(
    redisConnection({
      REDIS_HOST: "redis.internal",
      REDIS_PORT: "6380",
      REDIS_PASSWORD: "pw",
      REDIS_TLS: "true",
    }),
    {
      host: "redis.internal",
      port: 6380,
      password: "pw",
      tls: {},
    },
  );
  assert.deepEqual(
    redisConnection({
      REDIS_SENTINELS: "127.0.0.1:26379, [::1]:26380",
      REDIS_MASTER_NAME: "vod",
      REDIS_PASSWORD: "pw",
      REDIS_SENTINEL_PASSWORD: "spw",
      REDIS_TLS: "true",
    }),
    {
      sentinels: [
        { host: "127.0.0.1", port: 26379 },
        { host: "::1", port: 26380 },
      ],
      name: "vod",
      password: "pw",
      sentinelPassword: "spw",
      tls: {},
      sentinelTLS: {},
    },
  );
  assert.throws(
    () => redisConnection({ REDIS_SENTINELS: "127.0.0.1:26379" }),
    /REDIS_MASTER_NAME/,
  );
  for (const bad of [
    "127.0.0.1",
    "127.0.0.1:0",
    "::1:26379",
    "127.0.0.1:26379,",
  ]) {
    assert.throws(
      () =>
        redisConnection({ REDIS_SENTINELS: bad, REDIS_MASTER_NAME: "vod" }),
      /REDIS_SENTINELS/,
    );
  }
  assert.throws(() => redisConnection({ REDIS_PORT: "99999" }), /REDIS_PORT/);
});
