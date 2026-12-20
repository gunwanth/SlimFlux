import { local, processVideo, mediaTools } from "@slimflux/video-server";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const dir = await mkdtemp(join(tmpdir(), "slimflux-hardware-"));
const { ffmpeg, ffprobe } = mediaTools(),
  input = join(dir, "in.mp4");
const report = [];
try {
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1280x720:rate=30",
    "-t",
    "9",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    input,
  ]);
  for (const encoder of ["libx264", "h264_qsv"]) {
    const start = performance.now();
    const result = await processVideo({
      input,
      encoder,
      storage: local(dir),
      batchSize: 2,
    });
    const ms = Math.round(performance.now() - start);
    const tracks = [];
    for (const { height } of result.levels) {
      const file = join(dir, result.assetId, String(height), "index.m3u8");
      const list = await readFile(file, "utf8");
      const seconds = Array.from(list.matchAll(/#EXTINF:([0-9.]+)/g), (m) =>
        Number(m[1]),
      );
      const frames = JSON.parse(
        execFileSync(
          ffprobe,
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_frames",
            "-show_entries",
            "frame=key_frame",
            "-of",
            "json",
            "index.m3u8",
          ],
          { cwd: dirname(file), encoding: "utf8" },
        ),
      ).frames;
      assert.deepEqual(seconds, [4, 4, 1]);
      assert.equal(frames.length, 270);
      for (const i of [0, 120, 240]) assert.equal(frames[i].key_frame, 1);
      tracks.push({ height, frames: frames.length, seconds });
    }
    // Compare the full-size decoded output to the same source, frame for frame.
    const quality = spawnSync(
      ffmpeg,
      [
        "-nostdin",
        "-v",
        "info",
        "-i",
        join(dir, result.assetId, "720", "index.m3u8"),
        "-i",
        input,
        "-lavfi",
        "[0:v]setpts=PTS-STARTPTS[a];[1:v]setpts=PTS-STARTPTS[b];[a][b]ssim",
        "-f",
        "null",
        "-",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    const ssim = Number(/All:([0-9.]+)/.exec(quality.stderr.toString())?.[1]);
    assert.equal(quality.status, 0);
    assert(ssim > 0 && ssim <= 1);
    const row = { ssim, encoder, ms, tracks, ...result.compression };
    console.log(row);
    report.push(row);
  }
  await mkdir("results", { recursive: true });
  await writeFile("results/hardware.json", JSON.stringify(report, null, 2));
} finally {
  await rm(dir, { recursive: true, force: true });
}
