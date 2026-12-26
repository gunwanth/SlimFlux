// Local benchmark only. The loopback fixture is not a production upload API.
import { ChildProcess, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, createDecipheriv, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createReadStream, createWriteStream } from "node:fs";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import {
  doctor,
  local,
  processVideo,
  mediaTools,
} from "@slimflux/video-server";

const run = promisify(execFile);
const { ffmpeg, ffprobe } = mediaTools();
const now = () => performance.now();
const elapsed = (t) => Math.round(now() - t);
const hash = (b) => createHash("sha256").update(b).digest("hex");
const report = {
  date: new Date().toISOString(),
  cpu: cpus()[0].model,
  node: process.version,
  tools: await doctor(),
  ffmpeg: (await run(ffmpeg, ["-version"], { windowsHide: true })).stdout
    .split("\n")[0]
    .trim(),
  runs: [],
};
const root = await mkdtemp(join(tmpdir(), "slimflux-eval-"));
const store = local(root);
const token = randomUUID();
const uploads = new Map();
const objects = new Map();
const server = createServer(async (req, res) => {
  try {
    if (req.headers.authorization !== token) return res.writeHead(403).end();
    if (req.method === "PUT") {
      const file = uploads.get(req.url);
      if (!file) return res.writeHead(404).end();
      uploads.delete(req.url);
      await pipeline(req, createWriteStream(file, { flags: "wx" }));
      return res.writeHead(201).end();
    }
    if (req.method === "GET") {
      const file = objects.get(req.url);
      if (!file) return res.writeHead(404).end();
      return res.end(await readFile(file));
    }
    res.writeHead(405).end();
  } catch {
    res.writeHead(500).end();
  }
});

// Observe actual child lifetimes only inside this standalone benchmark.
const spawn = ChildProcess.prototype.spawn;
async function profile(job, row) {
  ChildProcess.prototype.spawn = function (options) {
    const start = now();
    this.once("exit", () => {
      const ms = elapsed(start);
      if (options.args.includes("-show_streams")) row.probeMs = ms;
      else {
        // A single FFmpeg process can produce several playlists in one batch.
        const heights = options.args.flatMap((arg) => {
          const match = /^(\d+)\/index\.m3u8$/.exec(arg);
          return match ? [match[1]] : [];
        });
        row.encodeMs[heights.join("+")] = ms;
      }
    });
    return spawn.call(this, options);
  };
  try {
    return await processVideo(job);
  } finally {
    ChildProcess.prototype.spawn = spawn;
  }
}
try {
  await new Promise((ok, fail) =>
    server.once("error", fail).listen(0, "127.0.0.1", ok),
  );
  const url = "http://127.0.0.1:" + server.address().port + "/";
  const headers = { authorization: token };
  for (const [width, height] of [
    [640, 360],
    [1280, 720],
    [1920, 1080],
  ]) {
    const src = join(root, "source.mp4"),
      name = "upload-" + height + ".mp4";
    await run(
      ffmpeg,
      [
        "-y",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=" + width + "x" + height + ":rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=400",
        "-t",
        "12",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        src,
      ],
      { windowsHide: true },
    );
    const row = {
      height,
      sourceBytes: (await stat(src)).size,
      encodeMs: {},
      objects: 0,
      storedBytes: 0,
    };
    const input = join(root, name);
    uploads.set("/" + name, input);
    objects.clear();
    assert.equal((await fetch(url + "source.mp4", { headers })).status, 404);
    let t = now();
    const put = await fetch(url + name, {
      headers: { ...headers, "content-length": String(row.sourceBytes) },
      method: "PUT",
      duplex: "half",
      body: createReadStream(src),
    });
    assert.equal(put.status, 201);
    row.uploadMs = elapsed(t);
    assert.equal(
      (await fetch(url + name, { headers, method: "PUT" })).status,
      404,
    );
    assert.equal(hash(await readFile(input)), hash(await readFile(src)));
    let key,
      writeMs = 0;
    const files = new Map();
    t = now();
    const result = await profile(
      {
        input,
        storage: {
          async put(path, file, type, signal) {
            const start = now();
            await store.put(path, file, type, signal);
            writeMs += now() - start;
            files.set(path, file);
            objects.set("/" + path, join(root, path));
          },
        },
        encryption: {
          uri: (a, k) => "/keys/" + a + "/" + k,
          async save(a, k, b) {
            key = b;
          },
        },
      },
      row,
    );
    row.processMs = elapsed(t);
    row.writeMs = Math.round(writeMs);
    row.ffmpegMs = Object.values(row.encodeMs).reduce((a, b) => a + b, 0);
    assert.deepEqual(
      Object.keys(row.encodeMs)
        .flatMap((batch) => batch.split("+"))
        .sort(),
      result.levels.map((level) => String(level.height)).sort(),
    );
    assert.ok(row.probeMs >= 0);
    row.otherMs = row.processMs - row.ffmpegMs - row.probeMs - row.writeMs;
    row.duration = result.meta.duration;
    row.objects = files.size;
    assert.equal([...files.keys()].at(-1), result.manifest);
    const retrieved = new Map();
    t = now();
    for (const path of files.keys()) {
      const r = await fetch(url + path, { headers });
      assert.equal(r.status, 200);
      const data = Buffer.from(await r.arrayBuffer());
      row.storedBytes += data.length;
      retrieved.set(path, data);
    }
    row.retrieveMs = elapsed(t);
    for (const [path, bytes] of retrieved)
      assert.equal(hash(bytes), hash(await readFile(join(root, path))));
    row.decodedLevels = 0;
    row.frames = {};
    async function countFrames(file) {
      const { stdout } = await run(
        ffmpeg,
        [
          "-v",
          "error",
          "-xerror",
          "-threads",
          "2",
          "-i",
          file,
          "-fps_mode",
          "passthrough",
          "-progress",
          "pipe:1",
          "-f",
          "null",
          "-",
        ],
        { windowsHide: true },
      );
      return Number([...stdout.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
    }
    row.sourceFrames = await countFrames(input);
    assert.equal(row.sourceFrames, 360);
    assert.equal(result.meta.video.frameCount, row.sourceFrames);
    assert.equal(result.meta.video.fps, 30);
    assert.ok(result.meta.audioTracks[0]?.sampleRate > 0);
    row.rates = {};
    const master = retrieved.get(result.manifest).toString().split("\n");
    for (const level of result.levels) {
      const prefix = result.assetId + "/" + level.height + "/";
      const list = retrieved.get(prefix + "index.m3u8").toString();
      const parts = [retrieved.get(prefix + "init.mp4")];
      const ivs = [...list.matchAll(/IV=0x(\w+)/g)];
      const names = list.split("\n").filter((line) => line.endsWith(".m4s"));
      assert.ok(ivs.length > 0 && ivs.length === names.length);
      const declaration =
        master[master.indexOf(level.height + "/index.m3u8") - 1];
      assert.ok(declaration.includes("FRAME-RATE=30.000"));
      const durations = [...list.matchAll(/^#EXTINF:([\d.]+),/gm)].map((m) =>
        Number(m[1]),
      );
      assert.equal(durations.length, names.length);
      // This 12s fixture has three full 4s segments. Measure ciphertext on the wire.
      assert.ok(durations.every((d) => Math.abs(d - 4) < 0.001));
      const bits = names.map((n) => retrieved.get(prefix + n).length * 8);
      const average = Math.round(
        bits.reduce((a, b) => a + b) / durations.reduce((a, b) => a + b),
      );
      const peak = Math.ceil(Math.max(...bits.map((b, i) => b / durations[i])));
      assert.ok(
        declaration.includes(
          "BANDWIDTH=" + peak + ",AVERAGE-BANDWIDTH=" + average + ",",
        ),
      );
      row.rates[level.height] = { average, peak };
      for (const [i, segment] of names.entries()) {
        const d = createDecipheriv(
          "aes-128-cbc",
          key,
          Buffer.from(ivs[i][1], "hex"),
        );
        parts.push(d.update(retrieved.get(prefix + segment)), d.final());
      }
      const decoded = join(root, "check.mp4");
      await writeFile(decoded, Buffer.concat(parts));
      const { stdout } = await run(
        ffprobe,
        ["-v", "error", "-show_streams", "-of", "json", decoded],
        { windowsHide: true },
      );
      const streams = JSON.parse(stdout).streams;
      const video = streams.find((s) => s.codec_type === "video");
      assert.equal(video.height, level.height);
      assert.equal(video.width, level.width);
      assert.equal(video.avg_frame_rate, "30/1");
      assert.equal(
        streams.find((s) => s.codec_type === "audio")?.codec_name,
        "aac",
      );
      row.frames[level.height] = await countFrames(decoded);
      assert.ok(row.frames[level.height] > 0);
      row.decodedLevels++;
    }
    row.frameMatch = Object.values(row.frames).every(
      (count) => count === row.sourceFrames,
    );
    report.runs.push(row);
    console.log(row);
    await mkdir("results", { recursive: true });
    await writeFile(
      "results/eval.json",
      JSON.stringify(report, null, 2) + "\n",
    );
  }
  if (report.runs.some((row) => !row.frameMatch)) process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
}
