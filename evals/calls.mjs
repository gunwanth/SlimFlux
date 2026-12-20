// Run in a dedicated process. Instrument the native boundaries before loading the SDK.
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url),
  cp = require("node:child_process"),
  fs = require("node:fs/promises");
const p = promisify.custom,
  exec = cp.execFile,
  run = exec[p],
  stat = fs.stat;
let encodes, probes, reads;
cp.execFile = exec.bind(cp);
cp.execFile[p] = function (file, args, ...rest) {
  if (args.includes("-show_streams")) probes++;
  else encodes++;
  return run.call(this, file, args, ...rest);
};
fs.stat = async (file, ...rest) => {
  if (String(file).endsWith(".m4s")) reads++;
  return stat(file, ...rest);
};
const sdk = require("@slimflux/video-server");
const root = await fs.mkdtemp(join(tmpdir(), "slimflux-calls-")),
  input = join(root, "sample.mp4");
try {
  cp.execFileSync(sdk.mediaTools().ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30",
    "-t",
    "5",
    "-threads",
    "2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    input,
  ]);
  for (const batchSize of [1, undefined, 4]) {
    encodes = probes = reads = 0;
    const objects = [];
    const r = await sdk.processVideo({
      input,
      batchSize,
      storage: { put: async (key) => objects.push(key) },
    });
    const segments = objects.filter((k) => k.endsWith(".m4s")).length;
    console.log({
      batchSize: batchSize ?? "auto",
      levels: r.levels.length,
      probes,
      encodes,
      reads,
      segments,
      writes: objects.length,
    });
    assert.equal(probes, 1);
    assert.equal(reads, segments);
    assert.equal(segments, 8);
    assert.equal(objects.length, 17);
    assert.equal(new Set(objects).size, objects.length);
    const max =
      batchSize ?? Math.max(1, Math.floor(availableParallelism() / 2));
    assert(encodes >= Math.ceil(4 / max) && encodes <= 4);
  }
} finally {
  cp.execFile = exec;
  fs.stat = stat;
  await fs.rm(root, { recursive: true, force: true });
}
