import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { uploadStatus } from "@slimflux/video-server";
import { enqueueReceivedUpload, receiveAndQueue } from "../deploy/upload.mjs";

async function* source(...chunks) {
  yield* chunks;
}

test("rapid upload resumes, verifies EOF and requeues from a completed receipt", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "slimflux-rapid-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assetId = randomUUID();
  const first = Buffer.alloc(4 * 1024 ** 2, 1);
  const last = Buffer.from([2, 3, 4]);
  const totalBytes = first.length + last.length;
  const writes = [];
  const upload = {
    root,
    assetId,
    totalBytes,
    expectedSha512: createHash("sha512")
      .update(first)
      .update(last)
      .digest("hex"),
    onUploadProgress: ({ receivedBytes }) => writes.push(receivedBytes),
    enqueue: assert.fail,
  };
  await assert.rejects(
    receiveAndQueue({ ...upload, body: source(first, last.subarray(0, 1)) }),
    { code: "UPLOAD_INVALID" },
  );
  assert.deepEqual(await uploadStatus(root, assetId), {
    offset: first.length,
    total: totalBytes,
    complete: false,
  });
  await assert.rejects(
    receiveAndQueue({
      ...upload,
      offset: first.length,
      body: source(last, Buffer.from([5])),
    }),
    { code: "UPLOAD_LIMIT_EXCEEDED" },
  );
  assert.equal((await uploadStatus(root, assetId)).complete, false);
  await assert.rejects(
    receiveAndQueue({
      ...upload,
      offset: first.length,
      body: source(last),
      async enqueue() {
        throw Error("Redis unavailable");
      },
    }),
    /Redis unavailable/,
  );
  const queued = [];
  const receipt = await enqueueReceivedUpload({
    root,
    assetId,
    async enqueue(id) {
      queued.push(id);
    },
  });
  assert.deepEqual(receipt, { assetId, receivedBytes: totalBytes });
  assert.deepEqual(writes, [first.length, totalBytes]);
  assert.deepEqual(queued, [assetId]);
  assert.deepEqual(
    await readFile(join(root, assetId + ".mp4")),
    Buffer.concat([first, last]),
  );
});
