import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mount } from "@slimflux/video-playback";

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
