import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Summarize only the metrics needed for comparison. Never copy request traces,
// paths to local binaries, signed URLs or raw provider responses into the report.
const rows = [];
async function collect(name, file, parse) {
  const path = join("results", file + ".json");
  const row = { name, file };
  rows.push(row);
  try {
    row.measuredAt = (await stat(path)).mtime.toISOString();
    const data = JSON.parse(await readFile(path, "utf8"));
    Object.assign(row, parse(data));
  } catch (e) {
    row.state = e.code === "ENOENT" ? "unverified" : "invalid";
  }
}
const verdict = (ok) => (ok ? "passed" : "failed");
await collect("SDK dependencies", "cycles", (graphs) => {
  const layers = [
    "manifests",
    "source",
    "sourceRuntime",
    "esm",
    "commonjs",
    "declarations",
    "commonjsTypes",
  ];
  return {
    state: verdict(
      layers.every(
        (layer) =>
          graphs[layer]?.nodes > 0 && graphs[layer].cycles.length === 0,
      ),
    ),
    graphs,
  };
});
for (const size of [1, 100])
  await collect(size + " GiB SDK staging", "resume-" + size, (r) => ({
    state: r.insufficientCapacity
      ? "capacity blocked"
      : verdict(r.completed && r.digestMatched && r.total === size * 2 ** 30),
    chunks: r.chunks,
    resumes: r.resumes,
    elapsedMs: r.elapsedMs,
  }));
await collect("100 GiB TCP rolling write", "transfer-100", (r) => ({
  state: verdict(r.bytes === 100 * 2 ** 30 && r.loopbackDigestMatched),
  window: r.window,
  elapsedMs: r.elapsedMs,
  peakRss: r.peakRss,
}));
await collect("Local stress", "stress", (r) => ({
  state: verdict(r.checks.length === 7 && r.checks.every((c) => c.passed)),
  checks: r.checks.map(
    ({ name, passed, elapsedMs, processingMs, grants, limited }) => ({
      name,
      passed,
      elapsedMs,
      processingMs,
      grants,
      limited,
    }),
  ),
}));
await collect("Encrypted round trip", "eval", (r) => ({
  state: verdict(r.runs.length === 3 && r.runs.every((c) => c.frameMatch)),
  runs: r.runs.map(
    ({ height, processMs, sourceBytes, storedBytes, frames }) => ({
      height,
      processMs,
      sourceBytes,
      storedBytes,
      frames,
    }),
  ),
}));
for (const profile of ["buffers", "congestion"])
  await collect("Chrome " + profile, profile, (r) => {
    const runs = r.runs.map((t) => ({
      kbps: t.kbps[1],
      target: t.bufferSeconds ?? 12,
      actual: t.summary?.down.bufferSeconds,
      requestMs: t.summary?.down.request?.delayMs,
      displayMs: t.summary?.down.display?.delayMs,
      stallsMs: t.summary?.rebufferMs,
      congestionDrops: t.summary?.droppedDuringCongestion,
      totalDrops: t.summary?.dropped,
      automatic: t.auto,
      errors: t.errors.length,
    }));
    const ok =
      runs.length === (profile === "buffers" ? 4 : 2) &&
      runs.every((t) => t.automatic && !t.errors && t.displayMs != null) &&
      r.media?.levels?.length > 0 &&
      r.media.levels.every((l) => l.frames === r.media.sourceFrames);
    return {
      state:
        ok && runs.some((t) => t.stallsMs || t.congestionDrops)
          ? "observed drops or stalls"
          : verdict(ok),
      runs,
    };
  });
await collect("Redis emulator only", "redis-emulated", (r) => ({
  state: verdict(r.emulated && r.admitted === 10 && r.rateLimited === 990),
}));
await collect("Redis and BullMQ", "redis", (r) => ({
  state: verdict(
    !r.emulated &&
      r.workerRestart &&
      r.completed === 100 &&
      r.rateLimited === 990,
  ),
}));
await collect("Database HLS playback", "database-playback", (r) => ({
  state: verdict(
    r.engine === "SQLite" &&
      r.anonymousDenied &&
      r.encrypted &&
      r.seek &&
      r.heights.join(",") === "240,360",
  ),
  ...r,
}));
await collect("Redis recovery", "redis-recovery", (r) => ({
  state: verdict(
    r.duplicatesAndRetry &&
      r.encryptedReplayWithoutSource &&
      r.workerKilledAndRecovered &&
      r.failedAttempts === 3 &&
      r.retryExhaustion &&
      r.aofRestart &&
      r.manualFailover &&
      r.sentinelFailover &&
      r.sentinelJobs === 101,
  ),
  ...r,
}));
for (const cloud of ["azure", "s3", "r2"])
  await collect("Live " + cloud, "live-" + cloud, (r) => ({
    state: verdict(r.provider === cloud && r.passed && r.checks.length === 4),
  }));
await mkdir("results", { recursive: true });
await writeFile("results/summary.json", JSON.stringify(rows, null, 2));
console.table(
  rows.map(({ name, state, measuredAt }) => ({ name, state, measuredAt })),
);
if (rows.some((r) => ["invalid", "failed"].includes(r.state)))
  process.exitCode = 1;
