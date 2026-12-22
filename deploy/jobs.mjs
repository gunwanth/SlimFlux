import { redisConnection } from "./reservations.mjs";
import { createVideoQueue } from "@slimflux/video-server/queue";
import { mediaTools } from "@slimflux/video-server";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { stat, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";

const queueName = process.env.SLIMFLUX_QUEUE?.trim();
const q = createVideoQueue({
  ...(queueName ? { name: queueName } : {}),
  connection: {
    ...redisConnection(process.env),
    ...(!process.env.REDIS_SENTINELS?.trim()
      ? { maxRetriesPerRequest: 1 }
      : {}),
  },
});
q.queue.on("error", (e) => console.error(e.message));
const [command, id] = process.argv.slice(2);
try {
  if (command === "load") console.log(await q.load());
  else if (command === "enqueue") console.log(await q.enqueue(id));
  else if (command === "status") console.log(await q.status(id));
  else if (command === "smoke") {
    const root = process.env.MEDIA_ROOT || "/data";
    const asset = randomUUID();
    const path = join(root, "input", asset + ".mp4");
    execFileSync(
      mediaTools().ffmpeg,
      [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x360:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=400",
        "-t",
        "5",
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-c:a",
        "aac",
        path,
      ],
      { windowsHide: true },
    );
    await assert.rejects(q.enqueue("../invalid"));
    await Promise.all([q.enqueue(asset), q.enqueue(asset)]);
    let status;
    for (let i = 0; i < 240; i++) {
      status = await q.status(asset);
      if (status?.state === "completed" || status?.state === "failed") break;
      await sleep(500);
    }
    assert.equal(status?.state, "completed");
    assert.equal(status.progress, 100);
    assert.deepEqual(status.result.heights, [240, 360]);
    const output = join(root, "output", asset);
    const playlist = await readFile(
      join(output, "media", "240", "index.m3u8"),
      "utf8",
    );
    assert.ok(playlist.includes("/keys/" + asset + "/" + status.result.keyId));
    assert.equal(
      (await stat(join(output, status.result.keyId + ".key"))).size,
      16,
    );
    await q.enqueue(asset);
    assert.deepEqual(await q.status(asset), status);
    const load = await q.load(true);
    const client = await q.queue.getBackend().client;
    const key = q.queue.toKey("load-snapshot");
    assert.deepEqual(JSON.parse(await client.get(key)), load);
    assert.deepEqual(await q.load(), load);
    await sleep(1200);
    assert.equal(await client.get(key), null);
    console.log(
      JSON.stringify({
        status,
        load,
        deduplicated: true,
        encrypted: true,
        cacheExpiry: true,
      }),
    );
  } else throw Error("Use load, enqueue UUID, status UUID or smoke");
} finally {
  await q.close();
}
