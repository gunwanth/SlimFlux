import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendUpload, uploadStatus } from "@slimflux/video-server";
const mib = 1024 ** 2;
if (!process.argv[2]) {
  const rows = [16, 256].map((n) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [fileURLToPath(import.meta.url), String(n)],
        { encoding: "utf8" },
      ),
    ),
  );
  console.table(rows);
  assert(rows[1].peakMiB - rows[0].peakMiB < 64, "peak grew by 64 MiB or more");
} else {
  const n = Number(process.argv[2]),
    chunk = Buffer.alloc(mib, 7),
    root = await mkdtemp(join(tmpdir(), "slimflux-memory-")),
    assetId = randomUUID();
  try {
    const hash = createHash("sha512");
    for (let i = 0; i < n; i++) hash.update(chunk);
    const expectedSha512 = hash.digest("hex");
    for (let i = 0; i < n; i++) {
      if (i === n / 2) {
        const status = await uploadStatus(root, assetId, true);
        assert.equal(status.offset, i * mib);
        const prefix = createHash("sha512");
        for (let j = 0; j < i; j++) prefix.update(chunk);
        assert.equal(status.sha512, prefix.digest("hex"));
      }
      await appendUpload({
        root,
        assetId,
        chunk,
        offset: i * mib,
        total: n * mib,
        expectedSha512,
      });
    }
    assert((await uploadStatus(root, assetId)).complete);
    console.log(
      JSON.stringify({
        sourceMiB: n,
        peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
