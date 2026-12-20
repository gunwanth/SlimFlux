import test from "node:test";
import assert from "node:assert/strict";
import {
  randomBytes,
  createDecipheriv,
  generateKeyPairSync,
} from "node:crypto";
import { sessions, assetId } from "@slimflux/video-auth";
import { authorizeMedia } from "@slimflux/video-auth/edge";
import { cloudFront } from "@slimflux/video-auth/aws";
import { azure } from "@slimflux/video-server/azure";
import { s3 } from "@slimflux/video-server/s3";
import { ladder, local } from "@slimflux/video-server";
import { demo } from "../examples/local.mjs";
import { mount } from "@slimflux/video-playback";
import {
  createVideoQueue,
  createVideoWorker,
} from "@slimflux/video-server/queue";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  probe,
  processVideo,
  processUpload,
  DEFAULT_MAX_BYTES,
  mediaTools,
} from "@slimflux/video-server";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import {
  mkdtemp,
  readdir,
  rm,
  readFile,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { localPlayback } from "@slimflux/video-auth/local";

test("short clear and encrypted VOD keep exact durations and a positive target", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "slimflux-short-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "short.mp4");
  execFileSync(mediaTools().ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=640x360:rate=30",
    "-frames:v",
    "9",
    "-c:v",
    "libx264",
    input,
  ]);
  for (const secure of [false, true]) {
    const result = await processVideo({
      input,
      storage: local(root),
      batchSize: 2,
      encryption: secure
        ? {
            uri: (a, k) => "/keys/" + a + "/" + k,
            save: async () => {},
          }
        : undefined,
    });
    assert.deepEqual(
      result.levels.map((l) => l.height),
      [240, 360],
    );
    for (const { height } of result.levels) {
      const playlist = await readFile(
        join(root, result.assetId, String(height), "index.m3u8"),
        "utf8",
      );
      assert.match(playlist, /^#EXT-X-TARGETDURATION:1$/m);
      assert.deepEqual(
        [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1])),
        [0.3],
      );
      assert.equal(playlist.includes("#EXT-X-KEY:METHOD=AES-128"), secure);
    }
  }
});

test("bounded streaming rejects overflows, truncation and cancellation without publishing", async () => {
  assert.equal(DEFAULT_MAX_BYTES, 107374182400);
  const root = await mkdtemp(join(tmpdir(), "slimflux-bounds-"));
  try {
    const job = { storage: { put: assert.fail }, stagingRoot: root };
    let consumed = false;
    async function* data() {
      consumed = true;
      yield Buffer.alloc(4);
      yield Buffer.alloc(3);
    }
    await assert.rejects(
      processUpload({
        ...job,
        body: data(),
        contentLength: DEFAULT_MAX_BYTES + 1,
      }),
      /byte limit/,
    );
    await assert.rejects(
      processUpload({ ...job, body: data(), crf: 35 }),
      /CRF/,
    );
    assert.equal(consumed, false);
    await assert.rejects(
      processUpload({ ...job, body: data(), limits: { maxBytes: 6 } }),
      /byte limit/,
    );
    await assert.rejects(
      processUpload({ ...job, body: data(), contentLength: 8 }),
      /Incomplete/,
    );
    await assert.rejects(
      processUpload({ ...job, body: data(), contentLength: 5 }),
      /declared/,
    );
    await assert.rejects(
      processUpload({
        ...job,
        body: Readable.from([]),
        signal: AbortSignal.abort(),
      }),
      { name: "AbortError" },
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("streamed input publishes a UUID hierarchy and exact byte totals, direct local playback checks access", async () => {
  const root = await mkdtemp(join(tmpdir(), "slimflux-stream-"));
  try {
    const input = join(root, "source.mp4"),
      asset = assetId(),
      out = join(root, "out");
    execFileSync(mediaTools().ffmpeg, [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=30",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      input,
    ]);
    const length = (await stat(input)).size;
    let pending = 0,
      peak = 0,
      drained = false;
    const barrier = Promise.withResolvers();
    await assert.rejects(
      processUpload({
        body: createReadStream(input),
        stagingRoot: root,
        uploadConcurrency: 2,
        storage: {
          begin: async () => ({
            store: {
              async put(name, file) {
                assert.ok(file.startsWith(root));
                pending++;
                peak = Math.max(peak, pending);
                try {
                  if (name.endsWith("init.mp4")) {
                    await Promise.race([
                      barrier.promise,
                      new Promise((r) => setTimeout(r, 3000).unref()),
                    ]);
                    throw Error("simulated failure");
                  }
                  barrier.resolve();
                  await new Promise((r) => setTimeout(r, 40));
                  await stat(file);
                } finally {
                  pending--;
                }
              },
            },
            commit: assert.fail,
            cleanup: async () => {
              drained = pending === 0;
            },
          }),
        },
      }),
      (e) =>
        e.code === "STORAGE_WRITE_FAILED" &&
        e.retryable === false &&
        e.cause.message === "simulated failure",
    );
    assert.equal(peak, 2);
    assert.equal(drained, true);
    const video = await processUpload({
      uploadConcurrency: 2,
      body: createReadStream(input, { highWaterMark: 4096 }),
      assetId: asset,
      contentLength: length,
      limits: { maxBytes: length },
      crf: 28,
      storage: local(out),
      stagingRoot: root,
    });
    assert.equal(video.manifest, asset + "/master.m3u8");
    const objects = (
      await readdir(join(out, asset), { recursive: true, withFileTypes: true })
    ).filter((file) => file.isFile());
    let total = 0;
    for (const file of objects)
      total += (await stat(join(file.parentPath, file.name))).size;
    assert.equal(video.compression.outputBytes, total);
    assert.equal(video.compression.inputBytes, length);
    assert.equal(video.compression.objects, objects.length);
    assert.equal(video.compression.crf, 28);
    const auth = sessions(randomBytes(32));
    const handle = localPlayback(out, {
      layout: "direct",
      auth,
      identify: async () => "u",
      canView: async (user) => user === "u",
    });
    const url = "https://app.example/" + video.manifest;
    assert.equal((await handle(new Request(url))).status, 403);
    const { token } = await auth.issue(asset, "u", "viewer");
    const response = await handle(
      new Request(url, { headers: { cookie: "vod=" + token } }),
    );
    assert.equal(response.status, 200);
    assert.equal(
      await response.text(),
      await readFile(join(out, video.manifest), "utf8"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
import { s3Origin } from "@slimflux/video-auth/aws";
test("reject unsafe player sessions before attaching and reject excessive input before probing", async () => {
  const input = fileURLToPath(import.meta.url);
  await assert.rejects(
    probe(input, { limits: { maxBytes: 1 }, ffprobe: "unused" }),
    /byte limit/,
  );
  await assert.rejects(
    probe(input, { limits: { maxPixels: 0 } }),
    /Invalid media limits/,
  );
  await assert.rejects(s3Origin({}, "bucket").sign("object", 3601), /lifetime/);
  for (const manifest of [
    "https://untrusted.invalid/a.m3u8",
    "data:,example",
    "//untrusted.invalid/a.m3u8",
    "https://name@localhost/a.m3u8",
  ]) {
    await assert.rejects(
      mount(
        {},
        { refresh: async () => ({ manifest, expiresAt: Date.now() + 50000 }) },
      ),
      /Untrusted media URL/,
    );
  }
  await assert.rejects(
    mount(
      {},
      {
        refresh: async () => ({
          manifest: "/a.m3u8",
          expiresAt: Date.now() - 1,
        }),
      },
    ),
    /Expired/,
  );
});
test("queue concurrency is validated before connecting", () => {
  for (const create of [
    createVideoQueue,
    createRequire(import.meta.url)("@slimflux/video-server/queue")
      .createVideoQueue,
  ]) {
    assert.throws(
      () => create({ connection: {}, name: "invalid:name" }),
      /Queue name/,
    );
  }
  for (const stalledInterval of [0, 999, 1500.5, 3600001, NaN]) {
    assert.throws(
      () =>
        createVideoWorker({ connection: {}, stalledInterval }, async () => {}),
      /stalled job check interval/,
    );
  }
  for (const lockDuration of [0, 4999, 3600001, NaN]) {
    assert.throws(
      () => createVideoWorker({ connection: {}, lockDuration }, async () => {}),
      /worker lock duration/,
    );
  }
  for (const maxStalledCount of [0, 11, 1.5, NaN]) {
    assert.throws(
      () =>
        createVideoWorker({ connection: {}, maxStalledCount }, async () => {}),
      /max stalled count/,
    );
  }
  assert.throws(
    () => createVideoWorker({ connection: {}, concurrency: 0 }, async () => {}),
    /concurrency/,
  );
});
test("buffer callback separates initial wait, rebuffer, recovery and teardown", async () => {
  const signals = [];
  const video = Object.assign(new EventTarget(), {
    currentTime: 5,
    buffered: { length: 2, start: (i) => [0, 9][i], end: (i) => [6, 20][i] },
    canPlayType: () => "probably",
    getVideoPlaybackQuality: () => ({ droppedVideoFrames: 2 }),
    removeAttribute() {},
    load() {},
  });
  const player = await mount(video, {
    native: true,
    refresh: async () => ({
      manifest: "/master.m3u8",
      expiresAt: Date.now() + 60000,
    }),
    onBuffer: (s) => signals.push(s),
  });
  const send = (name) => video.dispatchEvent(new Event(name));
  try {
    send("waiting");
    send("playing");
    video.seeking = true;
    send("waiting");
    video.seeking = false;
    send("waiting");
    send("waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
    send("playing");
  } finally {
    player.destroy();
  }
  send("waiting");
  assert.deepEqual(
    signals.map((s) => s.state),
    ["startup", "playing", "buffering", "playing"],
  );
  assert.ok(signals.at(-1).waitMs > 0);
  assert.equal(signals.at(-1).bufferedSeconds, 1);
  assert.equal(signals.at(-1).droppedFrames, 2);
});
test("no upscaling, path confinement", async () => {
  assert.deepEqual(
    ladder(640, 360).map((l) => l.height),
    [240, 360],
  );
  assert.equal(ladder(320, 179)[0].height, 178);
  await assert.rejects(local(".").put("../escape.mp4", "a", "b"));
});
test("scope, asset binding, tampering and expiry before warm cache", async () => {
  let t = 0,
    hits = 0;
  const auth = sessions(randomBytes(32), () => t),
    a = assetId();
  const { token } = await auth.issue(a, "alice", "viewer", 2);
  assert.equal(await auth.verify(token, assetId(), "viewer"), null);
  assert.equal(await auth.verify(token, a, "upload"), null);
  assert.equal(await auth.verify("X" + token, a, "viewer"), null);
  const cached = new Response("cached");
  const get = () =>
    authorizeMedia(
      new Request("https://example.org/" + a + "/240/seg0.m4s", {
        headers: { cookie: "vod=" + token },
      }),
      auth,
      async () => {
        hits++;
        return cached.clone();
      },
    );
  assert.equal(await (await get()).text(), "cached");
  t = 2000;
  assert.equal((await get()).status, 403);
  assert.equal(hits, 1);
  assert.equal(
    (await auth.keyResponse(token, a, "key", async () => assert.fail())).status,
    403,
  );
});
test("Azure uncommitted block is reused on restart", async (t) => {
  const dir = await mkdtemp("multipart-");
  const file = dir + "/large",
    size = 2097153;
  t.after(() => rm(dir, { recursive: true, force: true }));
  await (await import("node:fs/promises")).writeFile(file, Buffer.alloc(size));
  const blocks = [];
  let staged = 0,
    commits = 0;
  const store = azure({
    getBlockBlobClient: () => ({
      getBlockList: async () => ({ uncommittedBlocks: blocks }),
      stageBlock: async (name, _, size) => {
        blocks.push({ name, size });
        staged++;
      },
      commitBlockList: async (ids) => {
        assert.equal(ids[0], blocks[0].name);
        if (++commits === 1) throw Error("interrupted");
      },
      getProperties: async () => ({ contentLength: size }),
    }),
  });
  await assert.rejects(store.put("x", file, "video/mp4"), /interrupted/);
  await store.put("x", file, "video/mp4");
  assert.equal(staged, 2);
});
test("S3 aborts failed multipart uploads", async () => {
  const calls = [];
  const client = {
    async send(command) {
      calls.push(command.constructor.name);
      if (command.input.Body) {
        command.input.Body.destroy();
        throw Error("failed");
      }
      return { UploadId: "a" };
    },
  };
  const dir = await mkdtemp("multipart-");
  try {
    const file = dir + "/in";
    await writeFile(file, "");
    await truncate(file, 9000000);
    await assert.rejects(s3(client, "b").put("x", file, "video/mp4"), /failed/);
    assert.deepEqual(calls, [
      "CreateMultipartUploadCommand",
      "UploadPartCommand",
      "AbortMultipartUploadCommand",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("CloudFront issues custom policy cookies offline", () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const cookies = cloudFront(
    "https://cdn.example.org",
    "K123",
    privateKey,
  ).cookies(assetId(), new Date(Date.now() + 60000));
  assert.ok(cookies["CloudFront-Policy"] && cookies["CloudFront-Signature"]);
});
test("real encrypted VOD, auth on all objects and fMP4 decryption", async () => {
  const app = await demo();
  try {
    const { assetId: a, keyId: k, manifest, levels } = app.result;
    assert.equal(
      (
        await fetch(app.url + "/session", {
          method: "POST",
          headers: { "x-demo": "1" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(app.url + "/session", {
          method: "POST",
          headers: { authorization: "Bearer wrong" },
        })
      ).status,
      403,
    );
    assert.equal((await fetch(app.url + "/session")).status, 405);
    assert.equal(
      (await fetch(app.url + "/session", { method: "POST" })).status,
      403,
    );
    assert.equal(app.result.meta.video.codec, "h264");
    assert.equal(app.result.meta.video.fps, 30);
    assert.equal(app.result.meta.audioTracks[0].codec, "aac");
    assert.ok(app.result.meta.audioTracks[0].sampleRate > 0);
    const response = await fetch(app.url + "/session", {
      method: "POST",
      headers: { authorization: app.authorization },
    });
    const cookie = response.headers.get("set-cookie").split(";")[0];
    const keyUrl = app.url + "/keys/" + a + "/" + k;
    assert.equal(
      (await fetch(keyUrl, { method: "POST", headers: { cookie } })).status,
      405,
    );
    assert.equal(
      (await fetch(keyUrl + "wrong", { headers: { cookie } })).status,
      403,
    );
    assert.equal(
      (await fetch(app.url + "/unknown", { headers: { cookie } })).status,
      403,
    );
    async function get(path) {
      const url = app.url + "/" + path;
      assert.equal((await fetch(url)).status, 403);
      const r = await fetch(url, { headers: { cookie } });
      assert.equal(r.status, 200);
      assert.match(r.headers.get("cache-control"), /no-store/);
      return Buffer.from(await r.arrayBuffer());
    }
    const key = await get("keys/" + a + "/" + k);
    assert.equal(key.length, 16);
    const master = (await get(manifest)).toString();
    assert.match(master, /360\/index/);
    const ivs = new Set();
    for (const { height } of levels) {
      const prefix = a + "/" + height + "/";
      const list = (await get(prefix + "index.m3u8")).toString();
      assert.equal(
        (await get(prefix + "init.mp4")).toString("ascii", 4, 8),
        "ftyp",
      );
      const iv = [...list.matchAll(/IV=0x(\w+)/g)];
      assert.equal(
        [...list.matchAll(/#EXTINF:([\d.]+)/g)].reduce(
          (sum, m) => sum + Number(m[1]),
          0,
        ),
        13,
      );
      assert.equal(iv.length, 4);
      const sizes = [];
      for (const [i, [, hex]] of iv.entries()) {
        ivs.add(hex);
        const d = createDecipheriv("aes-128-cbc", key, Buffer.from(hex, "hex"));
        const segment = await get(prefix + "seg" + i + ".m4s");
        sizes.push(segment.length * 8);
        const bytes = Buffer.concat([d.update(segment), d.final()]);
        assert.ok(bytes.includes("moof") && bytes.includes("mdat"));
      }
      // Four-second target: the 1s tail qualifies only with its 4s neighbor.
      const peak = Math.ceil(
        Math.max(
          sizes[0] / 4,
          sizes[1] / 4,
          sizes[2] / 4,
          (sizes[2] + sizes[3]) / 5,
        ),
      );
      const average = Math.round(sizes.reduce((a, b) => a + b, 0) / 13);
      assert.ok(
        master.includes(
          "BANDWIDTH=" +
            peak +
            ",AVERAGE-BANDWIDTH=" +
            average +
            ",FRAME-RATE=30.000,RESOLUTION=" +
            levels.find((level) => level.height === height).width +
            "x" +
            height +
            "\n" +
            height +
            "/index.m3u8",
        ),
      );
    }
    assert.equal(ivs.size, 8);
  } finally {
    await app.close();
  }
});

test("small Azure objects use a single conditional upload", async () => {
  let calls = 0;
  const store = azure({
    getBlockBlobClient: () => ({
      upload: async (bytes, length, options) => {
        calls++;
        assert.equal(bytes.length, length);
        assert.equal(options.conditions.ifNoneMatch, "*");
        assert.equal(options.transactionalContentMD5.length, 16);
        assert.equal(options.blobHTTPHeaders.blobContentType, "video/mp4");
      },
    }),
  });
  await store.put("init.mp4", fileURLToPath(import.meta.url), "video/mp4");
  assert.equal(calls, 1);
});
