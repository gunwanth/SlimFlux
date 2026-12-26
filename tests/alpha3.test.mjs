import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { sessions } from "@slimflux/video-auth";
import { signedPlayback, privatePlayback } from "@slimflux/video-auth/edge";
import { processVideo, mediaTools } from "@slimflux/video-server";
import { createVideoQueue } from "@slimflux/video-server/queue";

test("signed VOD recovers a bodyless 304 only once, without forwarding viewer validators", async () => {
  const asset = randomUUID(),
    auth = sessions(randomBytes(32));
  const { token } = await auth.issue(asset, "viewer", "viewer", 60);
  let calls = 0,
    signs = 0,
    allowed = true,
    success = true;
  const policy = {
    auth,
    identify: async () => "viewer",
    canView: async () => allowed,
    readKey: assert.fail,
  };
  const handler = signedPlayback(
    {
      sign: async (path) => {
        signs++;
        return "https://media.invalid/" + path;
      },
    },
    policy,
    async (_, init) => {
      calls++;
      assert.equal(init.cache, "no-store");
      assert.equal(new Headers(init.headers).has("if-none-match"), false);
      if (calls % 2 === 1 || !success)
        return new Response(null, { status: 304 });
      return new Response("segment");
    },
  );
  const request = () =>
    new Request("https://watch.invalid/" + asset + "/240/seg0.m4s", {
      headers: {
        cookie: "vod-" + asset + "=" + token,
        "if-none-match": '"old"',
      },
    });
  const ok = await handler(request());
  assert.equal(await ok.text(), "segment");
  assert.equal(calls, 2);
  assert.equal(signs, 1);
  success = false;
  assert.equal((await handler(request())).status, 502);
  assert.equal(calls, 4);
  const custom = privatePlayback({
    ...policy,
    readMedia: async () =>
      new Response("body", {
        headers: { etag: '"a"', "last-modified": "yesterday" },
      }),
  });
  const media = await custom(request());
  assert.equal(media.headers.has("etag"), false);
  assert.equal(media.headers.has("last-modified"), false);
  assert.match(media.headers.get("cache-control"), /no-store/);
  allowed = false;
  assert.equal((await handler(request())).status, 403);
  assert.equal(calls, 4);
});

test("polls for one asset share a pending Redis read and refresh a racing completion", async (t) => {
  const service = createVideoQueue({
    connection: {
      host: "127.0.0.1",
      port: 1,
      lazyConnect: true,
      retryStrategy: () => null,
    },
  });
  service.queue.on("error", () => {});
  t.after(() => service.close().catch(() => {}));
  let reads = 0;
  const id = randomUUID();
  service.queue.getJob = async () => {
    const n = ++reads;
    return {
      progress: n === 1 ? 95 : 100,
      returnvalue: n === 1 ? null : { manifest: "ready" },
      getState: async () => "completed",
    };
  };
  const statuses = await Promise.all(
    Array.from({ length: 100 }, () => service.status(id)),
  );
  assert.equal(reads, 2);
  for (const row of statuses) {
    assert.equal(row.result.manifest, "ready");
    assert.equal(row.progress, 100);
  }
  await service.status(id);
  assert.equal(reads, 3);
});

test("post-encode storage has bounded concurrency, progress and a cancellable deadline", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "a3-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const input = join(root, "input.mp4");
  execFileSync(mediaTools().ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=30",
    "-t",
    "9",
    "-threads",
    "1",
    "-preset",
    "ultrafast",
    "-c:v",
    "libx264",
    input,
  ]);
  let active = 0,
    peak = 0;
  const events = [],
    keys = [];
  const result = await processVideo({
    input,
    onProgress: (e) => events.push(e),
    storage: {
      parallelWrites: true,
      async put(name) {
        if (name.endsWith(".m3u8")) assert.equal(active, 0);
        peak = Math.max(peak, ++active);
        await wait(15);
        keys.push(name);
        active--;
      },
    },
  });
  assert.equal(peak, 3);
  assert.equal(keys.at(-1), result.manifest);
  assert.equal(result.meta.video.frameCount, 270);
  assert.equal(result.meta.video.fps, 30);
  assert.ok(events.some((e) => e.stage === "publish" && e.percent < 97));
  assert.ok(events.every((e, i) => !i || e.percent > events[i - 1].percent));
  assert.equal(events.at(-1).percent, 100);
  const cancellations = [];
  let started = 0;
  await assert.rejects(
    processVideo({
      input,
      storageTimeoutMs: 80,
      uploadConcurrency: 3,
      storage: {
        async put(name, file, type, signal) {
          if (++started === 1) await wait(3000, null, { signal });
          else
            await new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  cancellations.push(signal.reason);
                  resolve();
                },
                { once: true },
              );
            });
        },
      },
    }),
    { code: "STORAGE_TIMEOUT" },
  );
  assert.equal(cancellations.length, 2);
  assert.equal(cancellations[0], cancellations[1]);
  assert.equal(cancellations[0].code, "STORAGE_TIMEOUT");
});
