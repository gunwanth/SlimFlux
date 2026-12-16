// Offline verification for a trusted worker output directory. No HTTP listener.
import { randomBytes, createDecipheriv } from "node:crypto";
import assert from "node:assert/strict";
import { isUuid, sessions } from "@slimflux/video-auth";
import { localPlayback } from "@slimflux/video-auth/local";

const [output, asset] = process.argv.slice(2);
assert.ok(
  output && isUuid(asset),
  "Supply the worker output directory and asset UUID",
);
let active = true;
const handle = localPlayback(output, {
  auth: sessions(randomBytes(32)),
  identify: async () => "offline-check",
  canView: async (subject, id) =>
    active && subject === "offline-check" && id === asset,
});
const base = "https://offline.invalid/";
const session = await handle(
  new Request(base + "session/" + asset, { method: "POST" }),
);
assert.equal(session.status, 200);
const cookie = session.headers.get("set-cookie").split(";")[0];
const request = (path) =>
  handle(new Request(base + path, { headers: { cookie } }));
async function get(path) {
  assert.equal((await handle(new Request(base + path))).status, 403);
  const r = await request(path);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("cache-control"), /no-store/);
  return Buffer.from(await r.arrayBuffer());
}
const master = (await get(asset + "/master.m3u8")).toString();
const levels = [...master.matchAll(/^(\d+)\/index\.m3u8$/gm)].map((m) => m[1]);
assert.ok(levels.length);
let fragments = 0;
for (const height of levels) {
  const prefix = asset + "/" + height + "/";
  const list = (await get(prefix + "index.m3u8")).toString();
  const init = await get(prefix + "init.mp4");
  assert.equal(init.toString("ascii", 4, 8), "ftyp");
  let cipher;
  const before = fragments;
  for (const line of list.split("\n")) {
    if (line.startsWith("#EXT-X-KEY:")) {
      const [, keyAsset, keyId, iv] = line.match(
        /URI="\/keys\/([\da-f-]+)\/([\da-f-]+)",IV=0x([\da-f]{32})/,
      );
      assert.equal(keyAsset, asset);
      assert.ok(isUuid(keyId));
      const bytes = await get("keys/" + asset + "/" + keyId);
      cipher = createDecipheriv("aes-128-cbc", bytes, Buffer.from(iv, "hex"));
    } else if (/^seg\d+\.m4s$/.test(line)) {
      const decrypted = Buffer.concat([
        cipher.update(await get(prefix + line)),
        cipher.final(),
      ]);
      assert.ok(decrypted.includes("moof") && decrypted.includes("mdat"));
      fragments++;
    }
  }
  assert.ok(fragments > before);
}
active = false;
assert.equal((await request(asset + "/master.m3u8")).status, 403);
console.log(
  JSON.stringify({
    levels,
    fragments,
    anonymousDenied: true,
    revokedDenied: true,
    decryption: true,
  }),
);
