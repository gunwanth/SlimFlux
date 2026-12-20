import {
  readdir,
  lstat,
  readFile,
  link,
  rm,
  mkdir,
  rmdir,
} from "node:fs/promises";
import { parseLength, digest } from "./resume.js";
import { fail } from "./runtime.js";
import { join } from "node:path";

/** Stop scheduling before shutting down a worker. Never force-unlock on a timer. */
export function scheduleCleanup(
  root: string,
  intervalMs: number,
  maxAgeMs: number,
  onError: (e: unknown) => void,
) {
  if (
    !Number.isInteger(intervalMs) ||
    intervalMs < 1000 ||
    intervalMs > 2147483647 ||
    !Number.isSafeInteger(maxAgeMs) ||
    maxAgeMs < 1
  )
    throw fail("INVALID_CLEANUP_CONFIG", "Invalid cleanup schedule");
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await recoverUploads(root, { maxAgeMs });
    } catch (e) {
      onError(e);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
// Only a single startup owner may reclaim stale directory locks.
// During normal service the sweeper must acquire the same lock as appendUpload.
export async function recoverUploads(
  root: string,
  { maxAgeMs = 86400000, exclusiveStartup = false } = {},
) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 1)
    throw fail("INVALID_CLEANUP_CONFIG", "Invalid expiry");
  const cutoff = Date.now() - maxAgeMs;
  const ids = new Set<string>();
  for (const name of await readdir(root)) {
    const match =
      /^([a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.(part|length|lock)$/.exec(
        name,
      );
    if (match) ids.add(match[1]);
  }
  const result = {
    completed: [] as string[],
    removed: [] as string[],
    busy: 0,
  };
  const info = (p: string) =>
    lstat(p).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
  for (const id of ids) {
    const base = join(root, id),
      lock = base + ".lock",
      part = base + ".part",
      meta = base + ".length",
      input = base + ".mp4";
    if (exclusiveStartup === true)
      await rmdir(lock).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
    try {
      await mkdir(lock);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      result.busy++;
      continue;
    }
    try {
      const p = await info(part),
        m = await info(meta),
        done = await info(input);
      if ([p, m, done].some((f) => f && !f.isFile())) continue;
      if (!p && !m) continue;
      const { total, expected } = parseLength(
        m && m.size <= 145 ? await readFile(meta, "utf8") : "",
      );
      if (done) {
        if (p && (p.ino !== done.ino || p.dev !== done.dev)) continue;
      } else if (
        p &&
        p.size > 0 &&
        p.size === total &&
        (!expected || (await digest(part)) === expected)
      ) {
        await link(part, input);
        result.completed.push(id);
      } else if (Math.max(p?.mtimeMs ?? 0, m?.mtimeMs ?? 0) < cutoff)
        result.removed.push(id);
      else continue;
      await rm(part, { force: true });
      await rm(meta, { force: true });
    } finally {
      await rmdir(lock);
    }
  }
  return result;
}
