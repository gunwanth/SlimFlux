import { chromium } from "playwright-core";
import { demo } from "../examples/local.mjs";
import { mediaTools } from "@slimflux/video-server";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { createDecipheriv } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const dir = await mkdtemp(join(tmpdir(), "slimflux-congestion-"));
const file = join(dir, "repeated.mp4");
const run = promisify(execFile);
const ff = (args) =>
  run(
    mediaTools().ffmpeg,
    ["-nostdin", "-hide_banner", "-threads", "2", ...args],
    { windowsHide: true },
  );
const matrix = process.argv.includes("--matrix");
const policy = process.argv.includes("--policy");
const playbackOnly = process.argv.includes("--playback-only");
const report = { policy, runs: [] };
let app, browser;
async function save() {
  await mkdir("results", { recursive: true });
  await writeFile(
    policy
      ? "results/congestion-policy.json"
      : matrix
        ? "results/buffers.json"
        : "results/congestion.json",
    JSON.stringify(report, null, 2) + "\n",
  );
}

// Record events and actual submitted video frames on the same browser clock.
function instrument() {
  const log = (window.log = []);
  document.addEventListener(
    "slimfluxbuffer",
    (e) => window.record("bufferSignal", e.detail),
    true,
  );
  const video = () => document.querySelector("video");
  window.record = (event, data = {}) => {
    const v = video();
    const buffered = v?.buffered;
    const q = v?.getVideoPlaybackQuality();
    log.push({
      event,
      ms: Math.round(performance.now()),
      time: v?.currentTime,
      buffer: buffered?.length
        ? buffered.end(buffered.length - 1) - v.currentTime
        : 0,
      height: v?.videoHeight,
      dropped: q?.droppedVideoFrames,
      total: q?.totalVideoFrames,
      ...data,
    });
  };
  const send = XMLHttpRequest.prototype.send,
    open = XMLHttpRequest.prototype.open;
  let requestId = 0;
  XMLHttpRequest.prototype.open = function (method, url, ...other) {
    const m = String(url).match(/\/(\d+)\/seg(\d+)\.m4s/);
    this.trace = m
      ? { level: +m[1], segment: +m[2], requestId: ++requestId }
      : null;
    return open.call(this, method, url, ...other);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const trace = this.trace;
    if (trace) {
      window.record("request", trace);
      for (const event of ["load", "abort", "error", "timeout"])
        this.addEventListener(event, () => window.record(event, trace), {
          once: true,
        });
    }
    return send.apply(this, args);
  };
  for (const event of [
    "playing",
    "waiting",
    "stalled",
    "seeking",
    "ended",
    "error",
    "pause",
  ])
    document.addEventListener(
      event,
      (e) => {
        if (e.target === video()) window.record(event);
      },
      true,
    );
  document.addEventListener("DOMContentLoaded", () => {
    let last;
    function frame(_, meta) {
      if (last !== meta.height) {
        last = meta.height;
        window.record("frame", { height: last, mediaTime: meta.mediaTime });
      }
      video().requestVideoFrameCallback(frame);
    }
    video().requestVideoFrameCallback(frame);
  });
}

function summarize(log) {
  const first = (event) => log.find((e) => e.event === event);
  const drop = first("drop"),
    restore = first("restore"),
    start = first("playing"),
    end = first("ended");
  const stalls = [];
  let wait;
  for (const e of log) {
    if (e.ms <= start.ms) continue;
    if (e.event === "waiting") wait ??= e.ms;
    if (wait && (e.event === "playing" || e.event === "ended")) {
      stalls.push({ atMs: wait, durationMs: e.ms - wait });
      wait = null;
    }
  }
  function change(at, dir) {
    const requested = new Set();
    for (const event of log) {
      if (event.ms >= at.ms && event.event === "request")
        requested.add(event.requestId);
    }
    const delay = (event) => {
      const e = log.find(
        (e) =>
          e.ms >= at.ms &&
          (dir > 0 || e.ms <= restore.ms) &&
          e.event === event &&
          (event !== "load" || requested.has(e.requestId)) &&
          (event === "frame" ? e.height - at.height : e.level - at.height) *
            dir >
            0,
      );
      return e
        ? {
            delayMs: e.ms - at.ms,
            height: event === "frame" ? e.height : e.level,
          }
        : null;
    };
    return {
      from: at.height,
      bufferSeconds: at.buffer,
      request: delay("request"),
      completed: delay("load"),
      display: delay("frame"),
    };
  }
  return {
    down: change(drop, -1),
    twoSegments: {
      budgetMs: 8000,
      requested: (change(drop, -1).request?.delayMs ?? Infinity) <= 8000,
      displayed: (change(drop, -1).display?.delayMs ?? Infinity) <= 8000,
    },
    up: change(restore, 1),
    stalls,
    rebufferMs: stalls.reduce((sum, x) => sum + x.durationMs, 0),
    playbackMs: end.ms - start.ms,
    duration: end.time,
    total: end.total,
    dropped: end.dropped,
    droppedDuringCongestion: restore.dropped - drop.dropped,
    rendered: log
      .filter((e) => e.event === "frame")
      .map((e) => [e.height, e.mediaTime]),
  };
}

async function trial(kbps, bufferSeconds) {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const rate = (speed) =>
    cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 20,
      downloadThroughput: speed * 125,
      uploadThroughput: -1,
    });
  if (matrix || policy)
    await page.route("**/*", async (route) => {
      if (route.request().resourceType() !== "document")
        return route.continue();
      const response = await route.fetch();
      const body = await response.text();
      assert(body.includes("mount(video, {"));
      await route.fulfill({
        response,
        body: body.replace(
          "mount(video, {",
          "mount(video, {bufferSeconds:" +
            (bufferSeconds ?? 12) +
            "," +
            (policy
              ? 'abr:{strategy:"conservative",maxHeight:1080},retry:{attempts:3,backoff:"exponential"},'
              : " "),
        ),
      });
    });
  const row = { bufferSeconds, kbps: [10000, kbps, 10000], errors: [] };
  report.runs.push(row);
  page.on("pageerror", (e) => row.errors.push(e.message));
  page.on("response", (r) => {
    if (!r.ok()) row.errors.push(r.status() + " " + new URL(r.url()).pathname);
  });
  await page.addInitScript(instrument);
  try {
    await rate(10000);
    await page.goto(app.privateUrl);
    await page.locator("video").evaluate((v) => {
      v.muted = true;
      return v.play();
    });
    await page.waitForFunction(
      () => window.log.some((e) => e.event === "frame" && e.height >= 720),
      null,
      { timeout: 30000 },
    );
    await rate(kbps);
    await page.evaluate(() => window.record("drop"));
    await page.waitForFunction(
      () => {
        const d = window.log.find((e) => e.event === "drop");
        return (
          window.log.some(
            (e) => e.event === "frame" && e.ms > d.ms && e.height < d.height,
          ) || performance.now() - d.ms > 24000
        );
      },
      null,
      { timeout: 35000 },
    );
    await rate(10000);
    await page.evaluate(() => window.record("restore"));
    await page.waitForFunction(
      () => document.querySelector("video").ended,
      null,
      { timeout: 90000 },
    );
    row.auto = (await page.locator("select").inputValue()) === "-1";
    row.summary = summarize(await page.evaluate(() => window.log));
    console.log(kbps, JSON.stringify(row.summary));
  } finally {
    row.log = await page.evaluate(() => window.log);
    await page.close();
    await save();
  }
}

async function inspect() {
  const r = await fetch(app.url + "/session", {
    method: "POST",
    headers: { authorization: app.authorization },
  });
  const headers = { cookie: r.headers.get("set-cookie").split(";")[0] };
  const { assetId: a, keyId: k, levels } = app.result;
  async function get(path) {
    const res = await fetch(app.url + "/" + path, { headers });
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer());
  }
  const key = await get("keys/" + a + "/" + k);
  async function frames(input) {
    const { stdout } = await run(
      mediaTools().ffprobe,
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_frames",
        "-show_entries",
        "stream=nb_read_frames",
        "-of",
        "csv=p=0",
        input,
      ],
      { windowsHide: true },
    );
    return Number(stdout.trim());
  }
  const sourceBytes = (await stat(file)).size;
  const media = (report.media = {
    sourceBytes,
    sourceFrames: await frames(file),
    bytes: (await get(a + "/master.m3u8")).length,
    levels: [],
  });
  for (const { height } of levels) {
    const prefix = a + "/" + height + "/";
    const playlist = await get(prefix + "index.m3u8");
    const parts = [await get(prefix + "init.mp4")];
    let bytes = playlist.length + parts[0].length;
    const lines = playlist.toString().split("\n");
    let iv;
    for (const line of lines) {
      if (line.startsWith("#EXT-X-KEY"))
        iv = Buffer.from(line.match(/IV=0x(\w+)/)[1], "hex");
      if (!line.endsWith(".m4s")) continue;
      const data = await get(prefix + line);
      bytes += data.length;
      const decoder = createDecipheriv("aes-128-cbc", key, iv);
      parts.push(decoder.update(data), decoder.final());
    }
    const output = join(dir, "variant.mp4");
    await writeFile(output, Buffer.concat(parts));
    const count = await frames(output);
    media.levels.push({ height, bytes, frames: count });
    media.bytes += bytes;
    if (height === 1080) {
      const { stderr } = await ff([
        "-i",
        file,
        "-threads",
        "2",
        "-i",
        output,
        "-filter_complex",
        "[0:v]settb=AVTB,setpts=N/(30*TB)[a];[1:v]settb=AVTB,setpts=N/(30*TB)[b];[a][b]ssim=shortest=1[v]",
        "-map",
        "[v]",
        "-an",
        "-f",
        "null",
        "-",
      ]);
      media.ssim1080 = Number(stderr.match(/All:([\d.]+)/)?.[1]);
    }
  }
  media.savingsPercent = 100 * (1 - media.bytes / sourceBytes);
  console.log(media);
  await save();
}
try {
  await ff([
    "-f",
    "lavfi",
    "-i",
    matrix
      ? "testsrc2=size=1280x720:rate=30"
      : "testsrc2=size=1920x1080:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    matrix ? "44" : "56",
    "-c:v",
    "libx264",
    "-threads",
    "3",
    "-preset",
    "ultrafast",
    "-crf",
    "27",
    "-c:a",
    "aac",
    file,
  ]);
  app = await demo(file);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  report.chrome = browser.version();
  for (const buffer of matrix ? [4, 12] : [undefined]) {
    for (const speed of [700, 300]) {
      try {
        await trial(speed, buffer);
      } catch (e) {
        report.runs.at(-1).errors.push(e.message);
        await save();
      }
    }
  }
  await browser.close();
  browser = null;
  if (!playbackOnly) await inspect();
  if (process.argv.includes("--require-two-segments"))
    assert(
      report.runs.every((r) => r.summary?.twoSegments.displayed),
      "Visible ABR downgrade exceeded two 4s segments",
    );
  if (!playbackOnly)
    assert.ok(
      report.media.sourceFrames > 0 &&
        report.media.levels.every((l) => l.frames === report.media.sourceFrames),
    );
  assert.ok(
    report.runs.every(
      (t) => t.auto && !t.errors.length && t.summary?.down.display,
    ),
  );
} finally {
  await browser?.close();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
}
