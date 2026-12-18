import { assetId, sessions } from "@slimflux/video-auth";
import { signedPlayback } from "@slimflux/video-auth/edge";
import { local, processVideo, mediaTools } from "@slimflux/video-server";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

// Small fixture only. One private edge and one immutable origin namespace.
const dir = await mkdtemp(join(tmpdir(), "slimflux-edge-"));
try {
  const input = join(dir, "input.mp4");
  execFileSync(mediaTools().ffmpeg, [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=30",
    "-t",
    "2",
    "-c:v",
    "libx264",
    input,
  ]);
  let key;
  const asset = assetId();
  const video = await processVideo({
    input,
    assetId: asset,
    storage: local(dir),
    encryption: {
      uri: (a, k) => "/keys/" + a + "/" + k,
      save: async (a, k, b) => {
        key = Buffer.from(b);
      },
    },
  });
  const object = asset + "/240/seg0.m4s",
    bytes = await readFile(join(dir, object));
  const auth = sessions(randomBytes(32));
  const cache = new Map();
  let clock = 0,
    hits = 0,
    reads = 0,
    signs = 0,
    acl = 0;
  const gateway = signedPlayback(
    {
      sign: async (path) => {
        signs++;
        return "https://origin.invalid/" + path + "?sig=fixture";
      },
    },
    {
      auth,
      identify: async () => null,
      canView: async (subject) => {
        acl++;
        return subject !== "blocked";
      },
      readKey: async () => key,
      async segments(name, load) {
        assert.equal(name, object);
        const entry = cache.get(name);
        if (entry && entry.until > clock) {
          hits++;
          return new Response(entry.bytes, {
            headers: { "Content-Type": "video/iso.segment" },
          });
        }
        const response = await load();
        if (response.status === 200)
          cache.set(name, {
            bytes: await response.clone().arrayBuffer(),
            until: clock + 30000,
          });
        return response;
      },
    },
    async (url) => {
      const u = new URL(url);
      assert.equal(u.origin, "https://origin.invalid");
      assert.equal(u.search, "?sig=fixture");
      reads++;
      return new Response(await readFile(join(dir, u.pathname.slice(1))));
    },
  );
  async function get(path, subject) {
    const { token } = await auth.issue(asset, subject, "viewer", 60);
    const response = await gateway(
      new Request("https://watch.invalid/" + path, {
        headers: { cookie: "vod-" + asset + "=" + token },
      }),
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.has("location"), false);
    return response;
  }
  for (let i = 0; i < 100; i++) {
    const r = await get(object, "viewer-" + i);
    assert.equal(r.status, 200);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes);
  }
  assert.equal((await get(object, "blocked")).status, 403);
  assert.equal(acl, 101);
  assert.equal(reads, 1);
  assert.equal(hits, 99);
  assert.equal(signs, 1);
  const report = {
    authorized: 100,
    hits,
    originReads: reads,
    signs,
    encryptedBytes: bytes.length,
    originBytesAvoided: bytes.length * hits,
    blockedOnHit: true,
  };
  clock += 30001;
  assert.equal((await get(object, "viewer")).status, 200);
  assert.equal(reads, 2);
  for (let i = 0; i < 2; i++) {
    assert.equal((await get(video.manifest, "viewer")).status, 200);
    assert.equal(
      (await get("keys/" + asset + "/" + video.keyId, "viewer")).status,
      200,
    );
  }
  assert.equal(reads, 4);
  assert.equal(cache.size, 1);
  Object.assign(report, {
    expiredEntryRefetched: true,
    playlistAndKeyBypass: true,
  });
  await mkdir("results", { recursive: true });
  await writeFile("results/virtual-cdn.json", JSON.stringify(report, null, 2));
  console.log(report);
} finally {
  await rm(dir, { recursive: true, force: true });
}
