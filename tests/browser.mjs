import { chromium } from "playwright-core";
import { demo } from "../examples/local.mjs";
import assert from "node:assert/strict";
const app = await demo(undefined, 8);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  let sessions = 0,
    keys = 0;
  page.on("console", (m) => console.log(m.text()));
  page.on("pageerror", console.error);
  page.on("response", (r) => {
    if (!r.ok()) console.error(r.status(), r.url());
    if (r.ok() && r.url().endsWith("/session")) sessions++;
    if (r.ok() && r.url().includes("/keys/")) keys++;
  });
  page.setDefaultTimeout(45000);
  await page.goto(app.privateUrl);
  await page.waitForFunction(
    () => document.querySelector("select").length === 3,
  );
  await page.selectOption("select", "0");
  await page.locator("video").evaluate((v) => {
    v.muted = true;
    return v.play();
  });
  await page.waitForFunction(
    () =>
      document.querySelector("video").currentTime > 8.1 &&
      document.querySelector("video").videoHeight === 240,
  );
  await page.selectOption("select", "1");
  await page.locator("video").evaluate((v) => (v.currentTime = 9));
  await page.waitForFunction(
    () =>
      document.querySelector("video").currentTime > 10 &&
      document.querySelector("video").videoHeight === 360,
  );
  assert.ok(keys && sessions >= 2);
  console.log({ sessions, keys, seek: true, quality: true });
} finally {
  await browser?.close();
  await app.close();
}
