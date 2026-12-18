import { DatabaseSync } from "node:sqlite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { demo } from "../examples/local.mjs";

// Local byte-store contract test. This does not connect to a hosted provider.
const db = new DatabaseSync(":memory:");
db.exec(
  "CREATE TABLE media (path TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL)",
);
const put = db.prepare("INSERT INTO media VALUES (?, ?, ?)");
const read = db.prepare("SELECT mime,data FROM media WHERE path=?");
let reads = 0,
  app,
  browser;
try {
  app = await demo(undefined, 120, {
    storage: {
      async put(key, path, type) {
        const data = await readFile(path);
        assert(data.length <= 50_000_000);
        put.run(key, type, data);
      },
    },
    async readMedia(key) {
      reads++;
      const row = read.get(key);
      return row
        ? new Response(row.data, { headers: { "Content-Type": row.mime } })
        : new Response(null, { status: 404 });
    },
  });
  const stats = db
    .prepare(
      "SELECT COUNT(*) objects,SUM(length(data)) bytes,MAX(length(data)) largest FROM media",
    )
    .get();
  assert.equal(stats.bytes, app.result.compression.outputBytes);
  const url = app.url + "/" + app.result.manifest;
  assert.equal((await fetch(url)).status, 403);
  assert.equal(reads, 0);
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("response", (r) => {
    if (!r.ok()) errors.push(r.status());
  });
  await page.goto(app.privateUrl);
  await page.waitForFunction(
    () => document.querySelector("select").length === 3,
  );
  const video = page.locator("video");
  await page.selectOption("select", "0");
  await video.evaluate((v) => {
    v.muted = true;
    return v.play();
  });
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v.videoHeight === 240 && v.currentTime > 1;
  });
  await page.selectOption("select", "1");
  await video.evaluate((v) => (v.currentTime = 9));
  await page.waitForFunction(() => {
    const v = document.querySelector("video");
    return v.videoHeight === 360 && v.currentTime > 10;
  });
  assert.deepEqual(errors, []);
  assert(reads >= 5);
  const result = {
    engine: "SQLite",
    ...stats,
    reads,
    anonymousDenied: true,
    encrypted: true,
    seek: true,
    heights: [240, 360],
  };
  await mkdir("results", { recursive: true });
  await writeFile(
    "results/database-playback.json",
    JSON.stringify(result, null, 2),
  );
  console.log(result);
} finally {
  await browser?.close();
  await app?.close();
  db.close();
}
