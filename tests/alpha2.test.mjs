import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtemp,
  rm,
  mkdir,
  stat,
  writeFile,
  readFile,
  utimes,
  cp,
} from "node:fs/promises";
import {
  uploadStatus,
  appendUpload,
  recoverUploads,
  scheduleCleanup,
  local,
  mediaTools,
  doctor,
  processVideo,
} from "@slimflux/video-server";
import { sessions } from "@slimflux/video-auth";
import { mount } from "@slimflux/video-playback";

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "alpha2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("server formats share one runtime", async (t) => {
  const root = await scratch(t),
    input = join(root, "source.mp4"),
    store = local(root);
  execFileSync(mediaTools().ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30",
    "-t",
    "0.4",
    "-threads",
    "1",
    "-c:v",
    "libx264",
    input,
  ]);
  const cjs = createRequire(import.meta.url)("@slimflux/video-server");
  const base = { input, resources: { memoryBudgetMiB: 220 } };
  let blocked = false;
  await processVideo({
    ...base,
    storage: {
      put: store.put,
      async begin(id) {
        await assert.rejects(cjs.processVideo({ ...base, storage: store }), {
          code: "ENCODE_CAPACITY_EXCEEDED",
          retryable: true,
        });
        blocked = true;
        return store.begin(id);
      },
    },
  });
  assert.equal(blocked, true);
  const done = await cjs.processVideo({ ...base, storage: store });
  assert.equal(done.levels.length, 2);
});
test("worker death, torn last chunk and stale cleanup preserve completed inputs", async (t) => {
  const root = await scratch(t),
    id = randomUUID(),
    p = join(root, id);
  const data = randomBytes(8192);
  await appendUpload({
    root,
    assetId: id,
    total: data.length,
    chunk: data.subarray(0, 1000),
    offset: 0,
  });
  // A second process exits with the append lock held.
  execFileSync(process.execPath, [
    "-e",
    'require("node:fs").mkdirSync(process.argv[1])',
    p + ".lock",
  ]);
  assert.equal((await recoverUploads(root)).busy, 1);
  await recoverUploads(root, { exclusiveStartup: true });
  assert.equal((await uploadStatus(root, id)).offset, 1000);
  await appendUpload({
    root,
    assetId: id,
    total: data.length,
    chunk: data.subarray(1000),
    offset: 1000,
  });
  const sha = (b) => createHash("sha512").update(b).digest("hex");
  assert.equal(sha(await readFile(p + ".mp4")), sha(data));
  const complete = randomUUID(),
    orphan = randomUUID(),
    busy = randomUUID();
  for (const asset of [complete, orphan, busy]) {
    const stem = join(root, asset);
    await writeFile(stem + ".length", String(asset === complete ? 8192 : 9000));
    await writeFile(stem + ".part", data);
    for (const ext of [".length", ".part"]) await utimes(stem + ext, 1, 1);
  }
  await mkdir(join(root, busy) + ".lock");
  assert.deepEqual(await recoverUploads(root), {
    busy: 1,
    completed: [complete],
    removed: [orphan],
  });
  assert.equal(sha(await readFile(join(root, complete) + ".mp4")), sha(data));
  assert.equal((await stat(join(root, busy) + ".part")).size, 8192);
  assert.equal(await uploadStatus(root, orphan), null);
  assert.equal((await uploadStatus(root, id)).complete, true);
});
test("automatic encoding, progress, stereo, presets and commit failure", async (t) => {
  const root = await scratch(t),
    input = join(root, "input.mp4"),
    storage = local(root);
  const { ffmpeg, ffprobe } = mediaTools();
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=stereo",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-threads",
    "2",
    "-c:a",
    "aac",
    input,
  ]);
  const events = [];
  const result = await processVideo({
    input,
    storage,
    batchSize: 2,
    hardwareAcceleration: "auto",
    preset: "balanced",
    requireAtomic: true,
    resources: { threads: 1, maxBatchPixels: 230400 },
    onProgress: (e) => events.push(e),
  });
  assert.equal(events[0].percent, 0);
  assert.equal(events.at(-1).percent, 100);
  assert.ok(
    events.some(
      (e) => e.stage === "encode" && Number.isFinite(e.estimatedSeconds),
    ),
  );
  assert.ok(events.every((e, i) => !i || events[i - 1].percent < e.percent));
  const playlist = join(root, result.assetId, "360", "index.m3u8");
  const meta = JSON.parse(
    execFileSync(ffprobe, [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      playlist,
    ]),
  );
  assert.equal(meta.streams.find((s) => s.codec_type === "audio").channels, 2);
  // Isolate the simulated unavailable QSV probe from other tests.
  execFileSync(process.execPath, [
    "-e",
    `
  const cp=require("node:child_process"), p=require("node:util").promisify.custom
  const original=cp.execFile[p];cp.execFile=cp.execFile.bind(cp)
  let attempted=false
  cp.execFile[p]=function(file,args,...opts){
    if(args.includes("h264_qsv")){attempted=true;return Promise.reject(Error("no device"))}
    return original.call(this,file,args,...opts)
  }
  const api=require("@slimflux/video-server")
  api.processVideo({input:process.argv[1],storage:api.local(process.argv[2]),hardwareAcceleration:"auto"})
  .then(r=>{require("node:assert")(attempted&&r.compression.crf===24)})
  `,
    input,
    root,
  ]);
  const compact = await processVideo({ input, storage, preset: "compact" });
  assert.equal(compact.compression.crf, 28);
  await assert.rejects(
    processVideo({
      input,
      storage: { put: async () => {} },
      requireAtomic: true,
    }),
    { code: "STORAGE_TRANSACTION_REQUIRED" },
  );
  const failId = randomUUID(),
    stages = [];
  await assert.rejects(
    processVideo({
      input,
      assetId: failId,
      onProgress: (e) => stages.push(e.percent),
      storage: {
        ...storage,
        begin: async (id) => ({
          ...(await storage.begin(id)),
          commit: async () => {
            throw Error("offline");
          },
        }),
      },
    }),
    { code: "STORAGE_COMMIT_FAILED" },
  );
  assert.ok(!stages.includes(100));
  await assert.rejects(stat(join(root, failId)), { code: "ENOENT" });
});
test("rotation deadline, revocation, audit privacy and fail-closed adapter", async () => {
  const previous = randomBytes(32),
    secret = randomBytes(32),
    asset = randomUUID(),
    events = [];
  let now = 0,
    revoked = false;
  const old = await sessions(previous, () => now).issue(
    asset,
    "viewer",
    "viewer",
  );
  const auth = sessions(secret, {
    now: () => now,
    previous: { secret: previous, until: 10 },
    isRevoked: async () => revoked,
    onAudit: (e) => events.push(e),
  });
  const read = (t) => auth.verify(t, asset, "viewer");
  assert.ok(await read(old.token));
  const fresh = await auth.issue(asset, "viewer", "viewer");
  now = 10;
  assert.equal(await read(old.token), null);
  assert.ok(await read(fresh.token));
  revoked = true;
  assert.equal(await read(fresh.token), null);
  assert.equal(
    await sessions(secret, {
      now: () => now,
      isRevoked: async () => {
        throw Error();
      },
    }).verify(fresh.token, asset, "viewer"),
    null,
  );
  assert.equal(events.at(-1).allowed, false);
  assert.ok(!JSON.stringify(events).includes(fresh.token));
});
test("playback metrics, cancellation during refresh and disposal", async () => {
  const events = [],
    abort = new AbortController();
  const video = Object.assign(new EventTarget(), {
    removeAttribute() {},
    load() {},
    getVideoPlaybackQuality: () => ({ droppedVideoFrames: 3 }),
  });
  let disposed = 0;
  const opts = {
    signal: abort.signal,
    abr: { maxHeight: 720 },
    retry: { attempts: 2 },
    refresh: async () => ({
      expiresAt: Date.now() + 9000,
      manifest: "/master.m3u8",
    }),
    adapter: ({ onQuality }) => {
      onQuality(1);
      return {
        destroy() {
          disposed++;
        },
        quality() {},
        levels: () => [240, 360],
      };
    },
    onMetrics: (m) => events.push(m),
  };
  await assert.rejects(mount(video, { ...opts, retry: { attempts: -1 } }));
  const player = await mount(video, opts);
  for (const e of ["playing", "waiting", "playing"])
    video.dispatchEvent(new Event(e));
  assert.equal(events.at(-1).level, 1);
  assert.equal(events.at(-1).droppedFrames, 3);
  assert.ok(events.at(-1).startupMs >= 0 && events.at(-1).rebufferRatio >= 0);
  abort.abort();
  player.destroy();
  assert.equal(disposed, 1);
  const stale = new AbortController();
  const pending = mount(video, { ...opts, signal: stale.signal });
  stale.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(disposed, 1);
});

test("a pinned digest survives resumption and corrupt crash recovery", async (t) => {
  const root = await scratch(t),
    assetId = randomUUID(),
    base = join(root, assetId);
  const sha = (b) => createHash("sha512").update(b).digest("hex");
  const job = { root, assetId, total: 6, expectedSha512: sha("abcdef") };
  await appendUpload({ ...job, offset: 0, chunk: Buffer.from("abc") });
  assert.equal((await uploadStatus(root, assetId, true)).sha512, sha("abc"));
  await assert.rejects(
    appendUpload({
      ...job,
      expectedSha512: sha("abcxyz"),
      offset: 3,
      chunk: Buffer.from("xyz"),
    }),
    { code: "UPLOAD_CONFLICT" },
  );
  await assert.rejects(
    appendUpload({
      ...job,
      expectedSha512: undefined,
      offset: 3,
      chunk: Buffer.from("xyz"),
    }),
    { code: "UPLOAD_INTEGRITY_FAILED" },
  );
  assert.equal((await uploadStatus(root, assetId)).offset, 3);
  await writeFile(base + ".part", "abcxyz");
  assert.deepEqual((await recoverUploads(root)).completed, []);
  await assert.rejects(stat(base + ".mp4"), { code: "ENOENT" });
  await writeFile(base + ".part", "abcdef");
  assert.deepEqual((await recoverUploads(root)).completed, [assetId]);
});
test("key requests recheck revocation and rotation grace after async lookup", async () => {
  const old = randomBytes(32),
    asset = randomUUID(),
    kid = randomUUID(),
    events = [];
  let time = 1,
    deny = false,
    expire = false,
    calls = 0;
  const { token } = await sessions(old, () => time).issue(
    asset,
    "user",
    "viewer",
  );
  const api = sessions(randomBytes(32), {
    now: () => time,
    previous: { secret: old, until: 10 },
    isRevoked: async () => {
      if (expire) time = 10;
      return deny;
    },
    onAudit: (e) => events.push(e.code),
  });
  const request = () =>
    api.keyResponse(token, asset, kid, async () => {
      calls++;
      return randomBytes(16);
    });
  assert.equal((await request()).status, 200);
  deny = true;
  assert.equal((await request()).status, 403);
  deny = false;
  expire = true;
  assert.equal((await request()).status, 403);
  assert.equal(calls, 1);
  assert.deepEqual(events, [
    "SESSION_ALLOWED",
    "SESSION_REVOKED",
    "SESSION_DENIED",
  ]);
});

test("timed expiry removes idle chunks while staged local assets remain invisible", async (t) => {
  const root = await scratch(t),
    assetId = randomUUID(),
    base = join(root, assetId);
  await appendUpload({
    root,
    assetId,
    total: 8,
    offset: 0,
    chunk: Buffer.from("test"),
  });
  for (const ext of [".part", ".length"]) await utimes(base + ext, 1, 1);
  const errors = [];
  const stop = scheduleCleanup(root, 1000, 5000, (e) => errors.push(e));
  try {
    for (let n = 0; n < 50; n++) {
      await new Promise((r) => setTimeout(r, 100));
      if ((await uploadStatus(root, assetId)) === null) break;
    }
    for (const ext of [".length", ".part"])
      await assert.rejects(stat(base + ext), { code: "ENOENT" });
    assert.deepEqual(errors, []);
  } finally {
    stop();
  }
  const file = join(root, "manifest");
  await writeFile(file, "#EXTM3U");
  const tx = await local(root).begin(assetId);
  try {
    await tx.store.put(
      assetId + "/master.m3u8",
      file,
      "application/vnd.apple.mpegurl",
    );
    await assert.rejects(stat(join(base, "master.m3u8")), { code: "ENOENT" });
    await tx.commit();
    assert.equal(await readFile(join(base, "master.m3u8"), "utf8"), "#EXTM3U");
  } finally {
    await tx.cleanup();
  }
});

test("public configuration and input errors expose safe codes", async () => {
  const check = (code) => ({ code, retryable: false });
  assert.throws(
    () => sessions(new Uint8Array(2)),
    check("INVALID_SIGNING_KEY"),
  );
  await assert.rejects(
    processVideo({ batchSize: 7, storage: local(".") }),
    check("INVALID_BATCH_SIZE"),
  );
  const secretPath = join(tmpdir(), randomUUID() + ".mp4");
  await assert.rejects(
    processVideo({ input: secretPath, storage: local(".") }),
    (e) =>
      e.code === "INPUT_NOT_FOUND" &&
      e.retryable === false &&
      !e.message.includes(secretPath),
  );
  await assert.rejects(
    mount({}, { retry: { attempts: -1 } }),
    check("INVALID_RETRY_POLICY"),
  );
  await assert.rejects(
    mount({}, { abr: { strategy: "other" } }),
    check("INVALID_ABR_POLICY"),
  );
  await assert.rejects(
    mount(
      {},
      {
        refresh: async () => {
          throw Error("private");
        },
      },
    ),
    check("SESSION_INITIALIZATION_FAILED"),
  );
  const { azureOrigin } = await import("@slimflux/video-auth/azure");
  assert.throws(
    () =>
      azureOrigin(() => {
        throw Error("private");
      }, "vod"),
    check("CREDENTIAL_PROVIDER_FAILED"),
  );
});
test("process memory admission excludes simultaneous jobs and releases on failure", async (t) => {
  const root = await scratch(t),
    input = join(root, "source.mp4");
  execFileSync(mediaTools().ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30",
    "-t",
    "0.4",
    "-threads",
    "1",
    "-c:v",
    "libx264",
    input,
  ]);
  const job = {
    input,
    storage: local(root),
    resources: { memoryBudgetMiB: 220 },
  };
  await assert.rejects(
    processVideo({ ...job, resources: { memoryBudgetMiB: 100 } }),
    { code: "ENCODE_CAPACITY_EXCEEDED", retryable: false },
  );
  let blocked = false;
  await assert.rejects(
    processVideo({
      ...job,
      storage: {
        put: assert.fail,
        async begin() {
          await assert.rejects(processVideo(job), {
            code: "ENCODE_CAPACITY_EXCEEDED",
            retryable: true,
          });
          blocked = true;
          throw Error("intentional failure");
        },
      },
    }),
  );
  assert(blocked);
  const result = await processVideo(job);
  assert.equal(result.levels.length, 2);
});
test("signedPlayback caches init.mp4 and segments while checking authorization and bypassing playlists/keys", async () => {
  const { signedPlayback } = await import("@slimflux/video-auth/edge");
  const asset = randomUUID(),
    kid = randomUUID(),
    auth = sessions(randomBytes(32)),
    cache = new Map(),
    cachedNames = [];
  let signs = 0,
    reads = 0,
    revoked = false;
  const gateway = signedPlayback(
    {
      sign: async (object) => {
        signs++;
        return "https://origin.invalid/" + object + "?sig=fixture";
      },
    },
    {
      auth,
      identify: async () => "viewer",
      canView: async () => !revoked,
      readKey: async () => randomBytes(16),
      async segments(name, load) {
        cachedNames.push(name);
        if (cache.has(name))
          return new Response(cache.get(name), {
            headers: { "Content-Type": "video/mp4" },
          });
        const res = await load();
        if (res.status === 200)
          cache.set(name, await res.clone().arrayBuffer());
        return res;
      },
    },
    async (url) => {
      reads++;
      return new Response(Buffer.from(new URL(url).pathname));
    },
  );
  const { token } = await auth.issue(asset, "viewer", "viewer", 60);
  const req = (path) =>
    gateway(
      new Request("https://watch.invalid/" + path, {
        headers: { cookie: "vod-" + asset + "=" + token },
      }),
    );
  const init = asset + "/240/init.mp4";
  const seg = asset + "/240/seg0.m4s";
  assert.equal((await req(init)).status, 200);
  assert.equal((await req(init)).status, 200);
  assert.equal((await req(seg)).status, 200);
  assert.equal((await req(seg)).status, 200);
  assert.equal(signs, 2);
  assert.equal(reads, 2);
  assert.deepEqual(cachedNames, [init, init, seg, seg]);
  assert.equal((await req(asset + "/master.m3u8")).status, 200);
  assert.equal((await req(asset + "/240/index.m3u8")).status, 200);
  assert.equal((await req("keys/" + asset + "/" + kid)).status, 200);
  assert.equal(cachedNames.length, 4);
  assert.equal(signs, 4);
  revoked = true;
  assert.equal((await req(init)).status, 403);
  assert.equal((await req(seg)).status, 403);
});
test("normalized configuration, binary, storage and missing-peer error codes", async (t) => {
  const root = await scratch(t),
    asset = randomUUID();
  const check = (code) => ({ code, retryable: false });
  await mkdir(join(root, asset));
  await assert.rejects(
    local(root).begin(asset),
    check("ASSET_ALREADY_EXISTS"),
  );
  await assert.rejects(
    doctor({ ffmpeg: join(root, "missing-ffmpeg") }),
    check("ENCODER_UNAVAILABLE"),
  );
  const { rateLimit } = await import("@slimflux/video-auth/edge");
  const { redisRateLimit } = await import("@slimflux/video-auth/redis");
  assert.throws(
    () => rateLimit({ clientKey: () => "a", windowMs: 0 }),
    check("INVALID_RATE_LIMIT"),
  );
  assert.throws(
    () =>
      redisRateLimit({
        clientKey: () => "a",
        command: async () => 1,
        windowMs: 0,
      }),
    check("INVALID_RATE_LIMIT"),
  );
  assert.throws(
    () => scheduleCleanup(root, 10, 1000, () => {}),
    check("INVALID_CLEANUP_CONFIG"),
  );
  await assert.rejects(
    recoverUploads(root, { maxAgeMs: 0 }),
    check("INVALID_CLEANUP_CONFIG"),
  );
  const { s3, r2 } = await import("@slimflux/video-server/s3");
  const { azure } = await import("@slimflux/video-server/azure");
  assert.throws(
    () => r2("bad", "bucket", { accessKeyId: "a", secretAccessKey: "b" }),
    check("INVALID_STORAGE_CONFIG"),
  );
  assert.throws(
    () => s3({ send: async () => ({}) }, "b", { partConcurrency: 99 }),
    check("INVALID_STORAGE_CONFIG"),
  );
  assert.throws(
    () => azure({} , { blockConcurrency: 99 }),
    check("INVALID_STORAGE_CONFIG"),
  );
  const isolated = join(root, "isolated");
  for (const [pkg, folder] of [
    ["@slimflux/video-auth", "packages/auth"],
    ["@slimflux/video-server", "packages/server"],
  ]) {
    await cp(
      join(folder, "package.json"),
      join(isolated, "node_modules", pkg, "package.json"),
    );
    await cp(
      join(folder, "dist"),
      join(isolated, "node_modules", pkg, "dist"),
      { recursive: true },
    );
  }
  await writeFile(
    join(isolated, "check.mjs"),
    `
    import assert from "node:assert/strict";
    import { cloudFront, s3Origin } from "@slimflux/video-auth/aws";
    import { azureOrigin } from "@slimflux/video-auth/azure";
    import { r2 } from "@slimflux/video-server/s3";
    import { createVideoQueue } from "@slimflux/video-server/queue";
    const check = { code: "PEER_DEPENDENCY_MISSING", retryable: false };
    assert.throws(() => cloudFront("https://cdn.invalid", "K1", "pem"), check);
    assert.throws(() => createVideoQueue({ connection: {} }), check);
    await assert.rejects(s3Origin({ send: async () => ({}) }, "b").sign("k", 60), check);
    await assert.rejects(azureOrigin({ getContainerClient(){}, getUserDelegationKey(){} }, "b").sign("k", 60), check);
    await assert.rejects(r2("${"0".repeat(32)}", "b", { accessKeyId: "a", secretAccessKey: "b" }).put("k", "f", "t"), check);
    `,
  );
  execFileSync(process.execPath, ["check.mjs"], {
    cwd: isolated,
    env: { ...process.env, NODE_PATH: "" },
  });
});
