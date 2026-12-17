import { probe, processVideo, local, mediaTools } from "@slimflux/video-server";
import { execFile } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const run = promisify(execFile);
const temp = await mkdtemp(join(tmpdir(), "slimflux-media-"));
const input = process.argv[2] ?? join(temp, "sample.mp4");
const { ffmpeg, ffprobe } = mediaTools();
const exec = (args) =>
  run(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "2", ...args], {
    windowsHide: true,
  });
async function inspect(file) {
  const meta = await probe(file);
  const { stdout } = await run(
    ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-select_streams",
      "v:0",
      "-count_frames",
      "-show_entries",
      "stream=nb_read_frames",
      "-of",
      "csv=p=0",
      file,
    ],
    { windowsHide: true },
  );
  const frames = Number(stdout.trim());
  assert.ok(frames > 0);
  if (!meta.audio) return { meta, frames };
  const { stderr } = await exec([
    "-protocol_whitelist",
    "file",
    "-i",
    file,
    "-map",
    "0:a:0",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const meanDb = Number(stderr.match(/mean_volume: ([-\d.]+) dB/)?.[1]);
  const peakDb = Number(stderr.match(/max_volume: ([-\d.]+) dB/)?.[1]);
  assert.ok(Number.isFinite(meanDb) && Number.isFinite(peakDb));
  const samples = Number([...stderr.matchAll(/n_samples: (\d+)/g)].at(-1)?.[1]);
  const { sampleRate, channels } = meta.audioTracks[0];
  const decodedAudioSeconds = samples / (sampleRate * channels);
  assert.ok(Number.isFinite(decodedAudioSeconds) && decodedAudioSeconds > 0);
  return { meta, frames, meanDb, peakDb, decodedAudioSeconds };
}
try {
  if (!process.argv[2]) {
    await exec([
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000",
      "-t",
      "8",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      "-c:a",
      "aac",
      "-metadata:s:a:0",
      "language=eng",
      input,
    ]);
  }
  const disk = local(temp);
  const objects = [];
  const storage = {
    async put(key, file, type, signal) {
      await disk.put(key, file, type, signal);
      objects.push({ key, type, bytes: (await stat(file)).size });
    },
  };
  const source = await inspect(input);
  const job = await processVideo({ input, storage });
  const master = await readFile(join(temp, job.manifest), "utf8");
  const variants = [];
  for (const { height, width } of job.levels) {
    const path = height + "/index.m3u8";
    assert.ok(master.split("\n").includes(path));
    const dir = join(temp, job.assetId, String(height));
    const playlist = await readFile(join(dir, "index.m3u8"), "utf8");
    assert.match(playlist, /#EXT-X-MAP:URI="init.mp4"/);
    const fragments = playlist.split("\n").filter((l) => l.endsWith(".m4s"));
    const output = join(temp, "variant.mp4");
    await pipeline(
      (async function* () {
        for (const file of ["init.mp4", ...fragments])
          yield* createReadStream(join(dir, file));
      })(),
      createWriteStream(output),
    );
    const video = await inspect(output);
    assert.equal(video.meta.width, width);
    assert.equal(video.meta.height, height);
    assert.equal(video.meta.video.codec, "h264");
    assert.equal(video.meta.audio, source.meta.audio);
    if (video.meta.audio) {
      const track = video.meta.audioTracks[0];
      assert.equal(track.codec, "aac");
      assert.equal(
        track.channels,
        Math.min(2, source.meta.audioTracks[0].channels),
      );
      if (!process.argv[2]) {
        assert.equal(track.language, "eng");
        assert.ok(
          Math.abs(video.decodedAudioSeconds - source.decodedAudioSeconds) <
            0.1,
        );
        assert.ok(Math.abs(video.meanDb - source.meanDb) < 1);
      }
    }
    variants.push({ ...video, fragments: fragments.length });
  }
  const bytes = objects.reduce((sum, x) => sum + x.bytes, 0);
  assert.equal(job.compression.outputBytes, bytes);
  const report = {
    source,
    variants,
    objects,
    bytes,
    savingsPercent: job.compression.savedPercent,
  };
  await mkdir("results", { recursive: true });
  await writeFile("results/media.json", JSON.stringify(report, null, 2) + "\n");
  console.table(
    [source, ...variants].map((v) => ({
      height: v.meta.height,
      frames: v.frames,
      fps: v.meta.video.fps,
      bytes: v.meta.sizeBytes,
      meanDb: v.meanDb,
      peakDb: v.peakDb,
      audioSeconds: v.decodedAudioSeconds,
    })),
  );
  console.log({ bytes, savingsPercent: report.savingsPercent });
} finally {
  await rm(temp, { recursive: true, force: true });
}
