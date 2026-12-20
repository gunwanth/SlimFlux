import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  appendUpload,
  mediaTools,
  local,
  processVideo,
} from "@slimflux/video-server";
import { rateLimit } from "@slimflux/video-auth/edge";
import { azureOrigin } from "@slimflux/video-auth/azure";
import { BlobServiceClient } from "@azure/storage-blob";
const run = promisify(execFile);
const { ffmpeg, ffprobe } = mediaTools();
await mkdir("results", { recursive: true });
const dir = await mkdtemp("results/stress-");
const report = { date: new Date(), node: process.version, checks: [] };
const file = join(dir, "source.mp4");
async function check(name, fn) {
  const start = performance.now();
  const row = { name };
  try {
    Object.assign(row, await fn());
    row.passed = true;
  } catch (e) {
    row.passed = false;
    row.error = e.name;
    console.error(e.message);
    process.exitCode = 1;
  }
  row.elapsedMs = Math.round(performance.now() - start);
  row.rss = process.memoryUsage().rss;
  report.checks.push(row);
  console.log(row);
  await writeFile("results/stress.json", JSON.stringify(report, null, 2));
}
try {
  await check("resume", async () => {
    const chunk = randomBytes(512 * 1024),
      total = 64 * chunk.length,
      assetId = randomUUID();
    const hash = createHash("sha256");
    let state = { offset: 0 };
    for (let i = 0; i < 64; i++) {
      const args = { chunk, total, assetId, offset: state.offset, root: dir };
      state = await appendUpload(args);
      hash.update(chunk);
      if (i % 8 === 0) await assert.rejects(appendUpload(args), /offset/);
    }
    assert.equal(
      hash.digest("hex"),
      createHash("sha256")
        .update(await readFile(state.input))
        .digest("hex"),
    );
    return { bytes: total, chunks: 64, replaysRejected: 8 };
  });
  await check("fixture", async () => {
    await run(
      ffmpeg,
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=1280x720:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=400",
        "-t",
        "6",
        "-threads",
        "2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        file,
      ],
      { windowsHide: true },
    );
  });
  await check("publication rollback", async () => {
    const root = join(dir, "rollback"),
      store = local(root),
      assetId = randomUUID();
    await assert.rejects(
      processVideo({
        input: file,
        assetId,
        storage: {
          ...store,
          async begin(id) {
            const tx = await store.begin(id);
            let writes = 0;
            return {
              ...tx,
              store: {
                async put(...args) {
                  if (++writes === 3) throw Error("injected storage failure");
                  return tx.store.put(...args);
                },
              },
            };
          },
        },
      }),
      (e) =>
        e.code === "STORAGE_WRITE_FAILED" &&
        e.cause.message === "injected storage failure",
    );
    assert.deepEqual(await readdir(root), []);
    return { orphanDirectories: 0 };
  });
  await check("parallel denials", async () => {
    const guard = rateLimit({ clientKey: () => "shared" }),
      req = new Request("https://localhost");
    let admitted = 0;
    const latency = [];
    for (let i = 0; i < 50; i++)
      await Promise.all(
        Array.from({ length: 200 }, async () => {
          const t = performance.now();
          const r = await guard(req, async () => {
            admitted++;
            return new Response(null, { status: 403 });
          });
          latency.push(performance.now() - t);
          assert([429, 403].includes(r.status));
        }),
      );
    assert.equal(admitted, 10);
    return {
      requests: 10000,
      admitted,
      limited: 10000 - admitted,
      p95Ms: latency.sort((a, b) => a - b)[9499],
    };
  });
  for (const batchSize of [1, 4])
    await check("encode batch " + batchSize, async () => {
      const start = performance.now();
      const result = await processVideo({
        input: file,
        batchSize,
        storage: local(dir),
      });
      const processingMs = Math.round(performance.now() - start);
      const frames = {};
      for (const { height } of result.levels) {
        const path = join(dir, result.assetId, String(height), "index.m3u8");
        const { stdout } = await run(
          ffprobe,
          [
            "-v",
            "error",
            "-count_frames",
            "-show_entries",
            "stream=codec_type,nb_read_frames",
            "-of",
            "json",
            path,
          ],
          { windowsHide: true },
        );
        const { streams } = JSON.parse(stdout);
        assert(
          streams.some(
            (s) => s.codec_type === "audio" && +s.nb_read_frames > 0,
          ),
        );
        frames[height] = +streams.find((s) => s.codec_type === "video")
          .nb_read_frames;
        assert.equal(frames[height], 180);
      }
      assert.equal(result.levels.length, 4);
      return { processingMs, frames, ...result.compression };
    });
  await check("offline Azure signing", async () => {
    const service = new BlobServiceClient(
      "https://slimfluxtest.blob.core.windows.net",
    );
    let grants = 0;
    service.getUserDelegationKey = async (signedStartsOn, signedExpiresOn) => {
      grants++;
      return {
        signedStartsOn,
        signedExpiresOn,
        signedObjectId: randomUUID(),
        signedTenantId: randomUUID(),
        signedVersion: "2023-11-03",
        signedService: "b",
        value: randomBytes(32).toString("base64"),
      };
    };
    const origin = azureOrigin(service, "private"),
      asset = randomUUID();
    for (let i = 0; i < 903; i += 43)
      await Promise.all(
        Array.from({ length: 43 }, async (_, j) => {
          const object = asset + "/720/seg" + (i + j) + ".m4s";
          const url = new URL(await origin.sign(object, 60));
          assert.equal(url.pathname, "/private/" + object);
          assert.equal(url.searchParams.get("sp"), "r");
          assert(url.searchParams.has("sig"));
        }),
      );
    assert.equal(grants, 1);
    return { signatures: 903, grants };
  });
} finally {
  await rm(dir, { recursive: true, force: true });
}
