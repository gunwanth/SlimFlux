import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants, getPriority, setPriority } from "node:os";
import { mediaTools } from "@slimflux/video-server";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";
import { signedPlayback } from "@slimflux/video-auth/edge";
import { demo } from "../examples/local.mjs";

// Tiny, immutable fixture. Keep the edge warm across two independent sessions.
const store = new Map(),
  cache = new Map(),
  runs = [];
let inject = true,
  hits = 0,
  reads = 0;
const app = await demo(
  undefined,
  180,
  {
    storage: {
      async put(name, file) {
        store.set(name, await readFile(file));
      },
    },
  },
  (policy) =>
    signedPlayback(
      { sign: async (name) => "https://origin.invalid/" + name },
      {
        ...policy,
        async segments(name, load) {
          if (cache.has(name)) {
            hits++;
            return cache.get(name).clone();
          }
          const result = await load();
          if (result.ok) cache.set(name, result.clone());
          return result;
        },
      },
      async (url, { signal }) => {
        const name = new URL(url).pathname.slice(1);
        reads++;
        await wait(100, undefined, { signal });
        if (inject && name.endsWith(".m4s")) {
          inject = false;
          return new Response(null, { status: 304 });
        }
        assert(store.has(name));
        return new Response(store.get(name));
      },
    ),
);
let browser, encoder, exit;
const loadMode = process.argv[2];
try {
  if (loadMode) {
    assert(["normal", "background"].includes(loadMode));
    const background = loadMode === "background";
    encoder = spawn(
      mediaTools().ffmpeg,
      [
        "-v",
        "error",
        "-nostdin",
        "-filter_threads",
        "1",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1920x1080:rate=30",
        "-threads",
        background ? "1" : "2",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-progress",
        "pipe:1",
        "-f",
        "null",
        "-",
      ],
      { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    exit = once(encoder, "exit");
    await once(encoder, "spawn");
    if (background) setPriority(encoder.pid, constants.priority.PRIORITY_LOW);
    await once(encoder.stdout, "data", { signal: AbortSignal.timeout(15000) });
    console.log({ loadMode, encoderPriority: getPriority(encoder.pid) });
    encoder.stdout.resume();
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  for (const phase of ["cold", "warm"]) {
    const page = await browser.newPage();
    const before = { hits, reads };
    const gets = [];
    page.on("response", (res) => {
      const path = new URL(res.url()).pathname;
      if (
        res.request().method() === "GET" &&
        /\.m3u8$|\.m4s$|\.mp4$|^\/keys\//.test(path)
      )
        gets.push({
          kind: path.startsWith("/keys/") ? "key" : path.split("/").at(-1),
          status: res.status(),
        });
    });
    await page.addInitScript(() => {
      let start, waiting;
      window.stats = { stalls: 0, stallMs: 0, samples: [] };
      for (const event of ["play", "playing", "waiting", "timeupdate"])
        document.addEventListener(
          event,
          (e) => {
            const v = e.target,
              now = performance.now(),
              s = window.stats;
            if (!(v instanceof HTMLVideoElement)) return;
            if (event === "play") start ??= now;
            if (event === "playing") {
              s.startupMs ??= Math.round(now - start);
              if (waiting) {
                s.stalls++;
                s.stallMs += Math.round(now - waiting);
                waiting = 0;
              }
            }
            if (event === "waiting" && s.startupMs != null && !v.seeking)
              waiting ??= now;
            if (
              event === "timeupdate" &&
              v.currentTime > 0 &&
              v.currentTime < v.duration - 1
            )
              for (let i = 0; i < v.buffered.length; i++)
                if (
                  v.buffered.start(i) <= v.currentTime &&
                  v.currentTime <= v.buffered.end(i)
                )
                  s.samples.push(v.buffered.end(i) - v.currentTime);
          },
          true,
        );
    });
    await page.goto(app.privateUrl);
    await page.locator("video").evaluate((v) => {
      v.muted = true;
      void v.play();
    });
    await page.waitForFunction(
      () => document.querySelector("video").ended,
      undefined,
      { timeout: 60000 },
    );
    const stats = await page.evaluate(() => {
      const { samples, ...s } = window.stats;
      const v = document.querySelector("video");
      const q = v.getVideoPlaybackQuality();
      return {
        ...s,
        peakBufferSec: Math.max(...samples),
        dropped: q.droppedVideoFrames,
        frames: q.totalVideoFrames,
        timing: performance
          .getEntriesByType("resource")
          .filter((r) => /\.(m4s|m3u8|mp4)$/.test(r.name))
          .map((r) => ({
            file: r.name.split("/").at(-1),
            ms: Math.round(r.duration),
          })),
      };
    });
    await page.close();
    if (encoder) assert.equal(encoder.exitCode, null);
    const row = {
      phase,
      hits: hits - before.hits,
      reads: reads - before.reads,
      ...stats,
      gets,
    };
    runs.push(row);
    console.log(JSON.stringify(row));
    assert(
      gets.some((g) => g.kind === "key") &&
        gets.some((g) => g.kind.endsWith(".m4s")),
    );
    assert(
      gets.every((g) => g.status === 200) &&
        stats.peakBufferSec > 0 &&
        stats.frames > 0,
    );
  }
  assert(!inject && runs[1].hits > 0);
  await mkdir("results", { recursive: true });
  await writeFile(
    loadMode
      ? "results/cdn-buffer-" + loadMode + ".json"
      : "results/cdn-buffer.json",
    JSON.stringify(runs, null, 2),
  );
} finally {
  if (encoder) encoder.kill();
  await exit?.catch(() => {});
  await browser?.close();
  await app.close();
}
