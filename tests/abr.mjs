import { chromium } from "playwright-core";
import { demo } from "../examples/local.mjs";
import { mediaTools } from "@slimflux/video-server";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const dir = await mkdtemp(join(tmpdir(), "slimflux-abr-"));
const report = { variants: [], requests: [], rendered: [], errors: [] };
let app, browser;
try {
  const input = process.argv[2] || join(dir, "test.mp4");
  if (!process.argv[2])
    execFileSync(
      mediaTools().ffmpeg,
      [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1920x1080:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440",
        "-t",
        "28",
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
        input,
      ],
      { windowsHide: true },
    );
  app = await demo(input);
  const session = await fetch(app.url + "/session", {
    method: "POST",
    headers: { authorization: app.authorization },
  });
  const headers = { cookie: session.headers.get("set-cookie").split(";")[0] };
  const get = async (path) => {
    const r = await fetch(app.url + "/" + app.result.assetId + "/" + path, {
      headers,
    });
    assert.equal(r.status, 200);
    return r;
  };
  const master = await (await get("master.m3u8")).text();
  const variants = [
    ...master.matchAll(/^#EXT-X-STREAM-INF:(.*)\n(\d+)\/index.m3u8/gm),
  ];
  assert.equal(variants.length, 5);
  for (const [, attrs, height] of variants) {
    const list = await (await get(height + "/index.m3u8")).text();
    const durations = [...list.matchAll(/#EXTINF:([\d.]+),/g)].map((m) =>
      Number(m[1]),
    );
    assert.deepEqual(durations, Array(7).fill(4));
    const rates = [];
    for (const [file] of list.matchAll(/^seg\d+\.m4s/gm)) {
      const segment = await (await get(height + "/" + file)).arrayBuffer();
      rates.push((segment.byteLength * 8) / 4);
    }
    assert.equal(rates.length, 7);
    const peak = Math.max(...rates);
    const average = Math.round(rates.reduce((a, b) => a + b, 0) / rates.length);
    assert.equal(Number(attrs.match(/^BANDWIDTH=(\d+)/)[1]), peak);
    assert.equal(Number(attrs.match(/AVERAGE-BANDWIDTH=(\d+)/)[1]), average);
    assert.match(attrs, new RegExp("RESOLUTION=\\d+x" + height + "$"));
    report.variants.push({
      height: Number(height),
      average,
      peak,
      segments: rates.length,
    });
  }
  console.table(report.variants);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const limit = async (kbps) =>
    cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 20,
      downloadThroughput: (kbps * 1000) / 8,
      uploadThroughput: -1,
    });
  await page.addInitScript(() => {
    window.sizes = [];
    document.addEventListener(
      "resize",
      (event) => {
        const v = event.target;
        if (v instanceof HTMLVideoElement && v.videoHeight)
          window.sizes.push({ seconds: v.currentTime, height: v.videoHeight });
      },
      true,
    );
  });
  page.on("pageerror", (e) => report.errors.push(e.message));
  page.on("response", (r) => {
    if (!r.ok())
      report.errors.push(r.status() + " " + new URL(r.url()).pathname);
    const m = r.url().match(/\/(\d+)\/seg(\d+)\.m4s$/);
    if (m)
      report.requests.push({ height: Number(m[1]), segment: Number(m[2]) });
  });
  // Let JS load before constraining media traffic. Never set a quality manually.
  let first = true;
  await page.route("**/master.m3u8", async (route) => {
    if (first) {
      first = false;
      await limit(550);
    }
    await route.continue();
  });
  const slow = page.waitForEvent(
    "requestfinished",
    (r) => r.url().endsWith("/seg1.m4s"),
    { timeout: 90000 },
  );
  await page.goto(app.privateUrl);
  const video = page.locator("video");
  await video.evaluate((v) => {
    v.muted = true;
    return v.play();
  });
  await slow;
  await limit(25000);
  await page.waitForFunction(
    () => document.querySelector("video").ended,
    null,
    { timeout: 90000 },
  );
  report.rendered = await page.evaluate(() => window.sizes);
  report.bandwidthKbps = [550, 25000];
  console.log(report.requests, report.rendered, report.errors);
  assert.equal(await page.locator("select").inputValue(), "-1");
  assert.deepEqual(report.errors, []);
  assert.ok(
    report.rendered.some((v) => v.height > report.rendered[0].height),
    "No automatic switch up",
  );
  report.passed = true;
} finally {
  await mkdir("results", { recursive: true });
  await writeFile("results/abr.json", JSON.stringify(report, null, 2) + "\n");
  await browser?.close();
  await app?.close();
  await rm(dir, { recursive: true, force: true });
}
