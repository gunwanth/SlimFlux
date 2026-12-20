import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile } from "node:fs/promises";
import { mount } from "@slimflux/video-playback";
import { doctor, mediaTools, processVideo } from "@slimflux/video-server";
import { azure } from "@slimflux/video-server/azure";
import { s3 } from "@slimflux/video-server/s3";

test("server imports and injected paths do not load the binary packages", async () => {
  const require = createRequire(import.meta.url);
  const paths = { ffmpeg: "host-encoder", ffprobe: "host-probe" };
  for (const api of [
    await import("@slimflux/video-server"),
    require("@slimflux/video-server"),
  ])
    assert.deepEqual(api.mediaTools(paths), paths);
  for (const name of ["@seankit/ffmpeg", "@seankit/ffprobe"])
    assert.equal(require.cache[require.resolve(name)], undefined);
});

const refresh = async () => ({
  manifest: "/master.m3u8",
  expiresAt: Date.now() + 60000,
});
function video() {
  return Object.assign(new EventTarget(), {
    ownerDocument: { baseURI: "https://app.example/" },
    removeAttribute() {},
    load() {},
  });
}

test("host engine gets validated URLs, quality switching and denial cleanup", async () => {
  const events = [];
  let report;
  const player = await mount(video(), {
    refresh,
    onError: (e) => events.push(e.message),
    adapter({ manifest, validateUrl, onError, bufferSeconds }) {
      assert.equal(manifest, "https://app.example/master.m3u8");
      assert.equal(bufferSeconds, 12);
      assert.throws(
        () => validateUrl("https://other.example/key"),
        /Untrusted/,
      );
      report = onError;
      return {
        levels: () => [240, 360],
        quality: (n) => events.push(n),
        destroy: () => events.push("closed"),
      };
    },
  });
  try {
    assert.deepEqual(player.levels(), [240, 360]);
    player.quality(1);
    player.quality(-1);
    assert.throws(() => player.quality(2));
    report(Error("denied"), 403);
    assert.throws(() => player.quality(0));
  } finally {
    player.destroy();
  }
  assert.deepEqual(events, [1, -1, "closed", "denied"]);
});

test("synchronous authorization failure releases the engine exactly once", async () => {
  let disposed = 0;
  await assert.rejects(
    mount(video(), {
      refresh,
      adapter({ onError }) {
        onError(Error("blocked"), 429);
        return {
          levels: () => [],
          quality() {},
          destroy() {
            disposed++;
          },
        };
      },
    }),
    /denied/,
  );
  assert.equal(disposed, 1);
});

test("visibility recovery coalesces missed session renewals", async (t) => {
  const v = video(),
    doc = (v.ownerDocument = Object.assign(new EventTarget(), v.ownerDocument, {
      visibilityState: "visible",
    }));
  let count = 0,
    time = Date.now();
  t.mock.method(Date, "now", () => time);
  const player = await mount(v, {
    refresh: async () => {
      count++;
      return refresh();
    },
    adapter: () => ({ destroy() {}, levels: () => [], quality() {} }),
  });
  try {
    time += 50000;
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(count, 2);
    await new Promise((r) => setImmediate(r));
  } finally {
    player.destroy();
  }
  time += 60000;
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(count, 2);
});

test("processVideo sliding pool avoids head-of-line stalls and drains on failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "slimflux-pool-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, "source.mp4");
  execFileSync(
    mediaTools().ffmpeg,
    [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=30",
      "-t",
      "10",
      "-preset",
      "ultrafast",
      "-c:v",
      "libx264",
      input,
    ],
    { windowsHide: true },
  );
  const finished = [];
  let slowStarted = false;
  await processVideo({
    input,
    uploadConcurrency: 2,
    storage: {
      async put(key) {
        if (key.endsWith(".m3u8")) return;
        if (!slowStarted) {
          slowStarted = true;
          await sleep(120);
          finished.push("slow");
          return;
        }
        await sleep(5);
        finished.push(key.split("/").pop());
      },
    },
  });
  assert.equal(finished.length, 4);
  assert.equal(finished.at(-1), "slow");

  let active = 0,
    drained = false,
    first = true;
  await assert.rejects(
    processVideo({
      input,
      uploadConcurrency: 2,
      storage: {
        async begin() {
          return {
            store: {
              async put(key) {
                if (key.endsWith(".m3u8")) return;
                active++;
                try {
                  if (first) {
                    first = false;
                    await sleep(60);
                  } else {
                    await sleep(10);
                    throw Error("part boom");
                  }
                } finally {
                  active--;
                }
              },
            },
            commit: assert.fail,
            cleanup: async () => {
              drained = active === 0;
            },
          };
        },
        put: assert.fail,
      },
    }),
    (e) =>
      e.code === "STORAGE_WRITE_FAILED" &&
      e.retryable === false &&
      e.cause.message === "part boom" &&
      !e.message.includes("part boom"),
  );
  assert.equal(drained, true);
});

test("s3 partConcurrency uploads parts concurrently in PartNumber order and drains before abort", async (t) => {
  for (const partConcurrency of [0, 9, 1.5])
    assert.throws(() => s3({}, "b", { partConcurrency }), /part concurrency/);

  const dir = await mkdtemp(join(tmpdir(), "slimflux-s3-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "big.mp4");
  await writeFile(file, "");
  await truncate(file, 17_000_000);

  let active = 0,
    peak = 0,
    completedParts;
  const okClient = {
    async send(cmd) {
      const name = cmd.constructor.name;
      if (name === "CreateMultipartUploadCommand") return { UploadId: "u1" };
      if (name === "UploadPartCommand") {
        active++;
        peak = Math.max(peak, active);
        try {
          cmd.input.Body.destroy();
          await sleep(cmd.input.PartNumber === 1 ? 45 : 5);
          return { ETag: "e" + cmd.input.PartNumber };
        } finally {
          active--;
        }
      }
      if (name === "CompleteMultipartUploadCommand") {
        completedParts = cmd.input.MultipartUpload.Parts;
        return {};
      }
      throw Error("Unexpected command: " + name);
    },
  };
  await s3(okClient, "b", { partConcurrency: 2 }).put(
    "k.mp4",
    file,
    "video/mp4",
  );
  assert.equal(peak, 2);
  assert.deepEqual(completedParts, [
    { PartNumber: 1, ETag: "e1" },
    { PartNumber: 2, ETag: "e2" },
    { PartNumber: 3, ETag: "e3" },
  ]);

  let abortedAfterDrain = false;
  const failClient = {
    async send(cmd) {
      const name = cmd.constructor.name;
      if (name === "CreateMultipartUploadCommand") return { UploadId: "u2" };
      if (name === "UploadPartCommand") {
        active++;
        try {
          cmd.input.Body.destroy();
          if (cmd.input.PartNumber === 1) {
            await sleep(45);
            return { ETag: "e1" };
          }
          await sleep(5);
          throw Error("part fail");
        } finally {
          active--;
        }
      }
      if (name === "AbortMultipartUploadCommand") {
        abortedAfterDrain = active === 0;
        return {};
      }
      throw Error("Unexpected command: " + name);
    },
  };
  await assert.rejects(
    s3(failClient, "b", { partConcurrency: 2 }).put("k.mp4", file, "video/mp4"),
    /part fail/,
  );
  assert.equal(abortedAfterDrain, true);
});

test("azure blockConcurrency stages blocks concurrently and preserves block ID order", async (t) => {
  for (const blockConcurrency of [0, 5, 1.5])
    assert.throws(() => azure({}, { blockConcurrency }), /block concurrency/);

  const dir = await mkdtemp(join(tmpdir(), "slimflux-az-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "big.mp4");
  const size = 4_500_000;
  await writeFile(file, Buffer.alloc(size));

  let active = 0,
    peak = 0,
    committed;
  const store = azure(
    {
      getBlockBlobClient: () => ({
        getBlockList: async () => ({ uncommittedBlocks: [] }),
        stageBlock: async (id) => {
          const idx = Buffer.from(id, "base64").readUInt32BE(0);
          active++;
          peak = Math.max(peak, active);
          try {
            await sleep(idx === 0 ? 45 : 5);
          } finally {
            active--;
          }
        },
        commitBlockList: async (ids) => {
          committed = ids;
        },
        getProperties: async () => ({ contentLength: size }),
      }),
    },
    { blockConcurrency: 2 },
  );
  await store.put("k.mp4", file, "video/mp4");
  assert.equal(peak, 2);
  assert.deepEqual(
    committed.map((id) => Buffer.from(id, "base64").readUInt32BE(0)),
    [0, 1, 2],
  );
});

test("doctor extracts version from banner in 3 calls and falls back only when absent", async () => {
  const real = await doctor();
  assert.match(real.encoder, /^ffmpeg version\b/i);
  assert.match(real.probe, /^ffprobe version\b/i);
  assert.equal(real.platform, process.platform);
  assert.equal(real.arch, process.arch);

  const script = `
    const assert = require("node:assert/strict");
    const { promisify } = require("node:util");
    const cp = require("node:child_process");
    const calls = [];
    let withBanner = true;
    cp.execFile = (file, args, opts, cb) => cb(Error("expected promisify.custom"));
    cp.execFile[promisify.custom] = async (file, args) => {
      calls.push(args);
      if (args[0] === "-encoders") {
        return {
          stdout: "V..... libx264\\nA..... aac\\n",
          stderr: withBanner ? "ffmpeg version 9.0.2-mock\\n" : "",
        };
      }
      if (args.includes("muxer=hls")) return { stdout: "fmp4", stderr: "" };
      if (args[0] === "-version") {
        return {
          stdout: (file.includes("ffprobe") ? "ffprobe" : "ffmpeg") + " version 9.0.2-fallback\\n",
          stderr: "",
        };
      }
      throw Error("unexpected args: " + args.join(" "));
    };
    const { doctor } = require("@slimflux/video-server");
    (async () => {
      const a = await doctor({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      assert.equal(a.encoder, "ffmpeg version 9.0.2-mock");
      assert.equal(a.probe, "ffprobe version 9.0.2-fallback");
      assert.equal(calls.length, 3);
      assert.equal(calls.some((c) => c[0] === "-version"), true);
      assert.equal(calls.filter((c) => c[0] === "-version").length, 1);
      calls.length = 0;
      withBanner = false;
      const b = await doctor({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
      assert.equal(b.encoder, "ffmpeg version 9.0.2-fallback");
      assert.equal(calls.length, 4);
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  execFileSync(process.execPath, ["-e", script], { stdio: "inherit" });
});

test("Redis code stays in its opt-in entry point and accepts a host command", async () => {
  const require = createRequire(import.meta.url);
  for (const entry of [
    "@slimflux/video-auth",
    "@slimflux/video-auth/edge",
    "@slimflux/video-auth/azure",
    "@slimflux/video-auth/local",
    "@slimflux/video-auth/aws",
  ]) {
    for (const file of [
      require.resolve(entry),
      new URL(import.meta.resolve(entry)),
    ]) {
      assert.doesNotMatch(
        await readFile(file, "utf8"),
        /EVALSHA|redis\.call|slimflux:limit:/,
      );
    }
  }
  for (const { redisRateLimit } of [
    await import("@slimflux/video-auth/redis"),
    require("@slimflux/video-auth/redis"),
  ]) {
    const calls = [];
    const guard = redisRateLimit({
      clientKey: () => "tenant:viewer",
      command: async (...args) => {
        calls.push(args);
        return calls.length === 1 ? "lease" : 1;
      },
    });
    assert.equal(calls.length, 0);
    const r = await guard(
      new Request("https://watch.invalid"),
      async () => new Response(null, { status: 204 }),
    );
    assert.equal(r.status, 204);
    assert.equal(calls.length, 2);
    for (const args of calls) {
      assert.equal(args[0], "EVALSHA");
      assert.equal(args[3], "slimflux:limit:tenant:viewer");
    }
  }
});
