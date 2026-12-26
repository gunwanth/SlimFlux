import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mediaTools, processVideo } from "@slimflux/video-server";

const root = await mkdtemp(join(tmpdir(), "slimflux-rtt-"));
try {
  const input = join(root, "source.mp4");
  execFileSync(mediaTools().ffmpeg, [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=30",
    "-t",
    "24",
    "-preset",
    "ultrafast",
    "-c:v",
    "libx264",
    input,
  ]);
  let reference;
  for (const uploadConcurrency of [1, 2, 3, 4, 8]) {
    let start,
      active = 0,
      peak = 0;
    const names = [];
    const result = await processVideo({
      input,
      uploadConcurrency,
      storage: {
        async put(name, file) {
          start ??= performance.now();
          if (name.endsWith(".m3u8")) assert.equal(active, 0);
          peak = Math.max(peak, ++active);
          await readFile(file);
          await sleep(50);
          names.push(name.slice(37));
          active--;
        },
      },
    });
    const elapsed = Math.round(performance.now() - start);
    assert.equal(names.at(-1), "master.m3u8");
    assert.equal(names.at(-2), "240/index.m3u8");
    assert.equal(peak, Math.min(7, uploadConcurrency));
    const output = {
      files: names.sort(),
      bytes: result.compression.outputBytes,
    };
    reference ??= output;
    assert.deepEqual(output, reference);
    console.log(
      JSON.stringify({
        uploadConcurrency,
        peak,
        objects: names.length,
        simulatedRttMs: 50,
        publicationMs: elapsed,
      }),
    );
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
