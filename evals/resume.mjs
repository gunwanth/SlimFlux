import { appendUpload, uploadStatus } from "@slimflux/video-server";
import { createReadStream } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, statfs, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";

const gib = Number(process.argv[2] ?? 1);
assert(Number.isInteger(gib) && gib >= 1 && gib <= 100);
const volume = process.argv[3] ?? "results";
await mkdir("results", { recursive: true });
const root = await mkdtemp(join(volume, "upload-eval-"));
const diskHeadroom = 2 ** 31;
const assetId = randomUUID(),
  total = gib * 2 ** 30;
const digest = createHash("sha256"),
  readBack = createHash("sha256");
const start = performance.now();
const stats = await statfs(root);
const row = {
  total,
  freeBefore: stats.bsize * stats.bavail,
  diskHeadroom,
  completed: false,
  chunks: 0,
  resumes: 0,
};
try {
  const chunk = randomBytes(8 * 1024 ** 2);
  let offset = 0,
    input;
  while (offset < total) {
    chunk.writeUInt32LE(row.chunks);
    const result = await appendUpload({
      assetId,
      root,
      offset,
      total,
      diskHeadroom,
      chunk,
    });
    digest.update(chunk);
    row.chunks++;
    offset = result.offset;
    input = result.input;
    if (row.chunks % 16 === 0) {
      // Reconstruct from disk without relying on an acknowledgement.
      const state = await uploadStatus(root, assetId);
      assert.equal(state.offset, offset);
      assert.equal(state.complete, offset === total);
      offset = state.offset;
      row.resumes++;
    }
  }
  assert.equal(offset, total);
  for await (const data of createReadStream(input)) readBack.update(data);
  assert.equal(digest.digest("hex"), readBack.digest("hex"));
  row.completed = true;
  row.digestMatched = true;
} catch (e) {
  if (e.message !== "Insufficient staging space") throw e;
  row.insufficientCapacity = true;
  process.exitCode = 2;
} finally {
  row.elapsedMs = Math.round(performance.now() - start);
  await rm(root, { recursive: true, force: true });
  await writeFile(
    "results/resume-" + gib + ".json",
    JSON.stringify(row, null, 2),
  );
  console.log(row);
}
