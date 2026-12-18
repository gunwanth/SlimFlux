import { createServer, connect } from "node:net";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";
import { mkdtemp, open, rm, statfs, mkdir, writeFile } from "node:fs/promises";
import { randomBytes, createHash } from "node:crypto";
import assert from "node:assert/strict";
const n = Number(process.argv[2] ?? 1);
assert(Number.isInteger(n) && n > 0 && n <= 100);
await mkdir("results", { recursive: true });
const dir = await mkdtemp("results/window-");
const file = await open(dir + "/data", "wx+", 0o600);
const block = randomBytes(1024 ** 2),
  window = 256 * block.length;
const server = createServer();
let bytes = 0,
  peak = 0;
const start = performance.now();
const sent = createHash("sha256"),
  received = createHash("sha256");
let client, socket;
try {
  const fs = await statfs(dir);
  assert(fs.bavail * fs.bsize > 2 * window);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const incoming = once(server, "connection");
  client = connect(server.address().port, "127.0.0.1");
  [socket] = await incoming;
  await Promise.all([
    pipeline(async function* () {
      for (let i = 0; i < n * 1024; i++) {
        sent.update(block);
        yield block;
      }
    }, client),
    (async () => {
      let offset = 0;
      for await (const data of socket) {
        received.update(data);
        for (let pos = 0; pos < data.length;) {
          const { bytesWritten: b } = await file.write(
            data,
            pos,
            Math.min(data.length - pos, window - offset),
            offset,
          );
          assert(b > 0);
          pos += b;
          offset += b;
          bytes += b;
          if (offset === window) {
            await file.sync();
            offset = 0;
            peak = Math.max(peak, process.memoryUsage().rss);
            console.log(bytes / 2 ** 30, "GiB");
          }
        }
      }
    })(),
  ]);
  assert.equal(bytes, n * 2 ** 30);
  assert.equal(sent.digest("hex"), received.digest("hex"));
  const result = {
    bytes,
    window,
    peakRss: peak,
    elapsedMs: Math.round(performance.now() - start),
    loopbackDigestMatched: true,
  };
  await writeFile("results/transfer-" + n + ".json", JSON.stringify(result));
  console.log(result);
} finally {
  client?.destroy();
  socket?.destroy();
  server.close();
  await file.close();
  await rm(dir, { recursive: true, force: true });
}
