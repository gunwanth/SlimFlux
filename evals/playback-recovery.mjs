import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { demo } from "../examples/local.mjs";

const app = await demo(undefined, 30);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  for (const [status, failures] of [
    [503, 2],
    [503, 99],
    [401, 99],
    [403, 99],
    [429, 99],
  ]) {
    const page = await browser.newPage();
    let requests = 0;
    const at = [];
    await page.route("**/*", async (route) => {
      const req = route.request();
      if (req.resourceType() === "document") {
        const response = await route.fetch();
        const body = await response.text();
        assert(body.includes("mount(video, {"));
        return route.fulfill({
          response,
          body: body
            .replace(/^(\s*)onError,$/m, "$1onError:e=>window.failure=e.code,")
            .replace(
              "mount(video, {",
              'mount(video, {abr:{strategy:"conservative",maxHeight:240},retry:{attempts:2,backoff:"exponential"},onMetrics:m=>window.stats=m,',
            ),
        });
      }
      if (
        new URL(req.url()).pathname.endsWith("/master.m3u8") &&
        (at.push(performance.now()), ++requests <= failures)
      )
        return route.fulfill({ status, body: "simulated" });
      return route.continue();
    });
    await page.goto(app.privateUrl);
    if (failures === 2) {
      await page.locator("video").evaluate((v) => {
        v.muted = true;
        return v.play();
      });
      await page.waitForFunction(
        () => document.querySelector("video").currentTime > 1,
      );
      const stats = await page.evaluate(() => window.stats);
      assert(Number.isFinite(stats.startupMs));
      assert.equal(
        await page.locator("video").evaluate((v) => v.videoHeight),
        240,
      );
      assert.equal(requests, 3);
      console.log({ status, requests, stats });
    } else {
      await page.waitForFunction(() => window.failure, undefined, {
        timeout: 12000,
      });
      await page.waitForTimeout(2200);
      assert.equal(
        await page.evaluate(() => window.failure),
        status === 503
          ? "NETWORK_FAILED"
          : status === 429
            ? "RATE_LIMITED"
            : "PLAYBACK_DENIED",
      );
      assert.equal(requests, status === 503 ? 3 : 1);
      assert.equal(await page.locator("video").getAttribute("src"), null);
      console.log({ status, requests });
    }
    if (status === 503) {
      const gaps = at.slice(1).map((n, i) => Math.round(n - at[i]));
      console.log({ gaps });
      assert(
        gaps[0] >= 450 && gaps[1] >= 950 && gaps[0] < 1800 && gaps[1] < 3000,
      );
    }
    await page.close();
  }
} finally {
  await browser?.close();
  await app.close();
}
