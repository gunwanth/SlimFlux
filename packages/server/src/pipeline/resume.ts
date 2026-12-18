import { setTimeout as wait } from "node:timers/promises";
import {
  mkdir,
  open,
  link,
  rm,
  stat,
  readFile,
  writeFile,
  rmdir,
} from "node:fs/promises";
import { join } from "node:path";
import { limits } from "../media/limits.js";
import { reserve } from "./capacity.js";

function basePath(root: string, id: string) {
  if (
    typeof id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      id,
    )
  )
    throw Error("Invalid upload chunk");
  return join(root, id);
}

/** Recover the authoritative offset after a lost response. Never return local paths to clients. */
export async function uploadStatus(root: string, assetId: string) {
  const base = basePath(root, assetId),
    lock = base + ".lock";
  const size = async (path: string) =>
    stat(path).then(
      (f) => f.size,
      (e) => {
        if (e.code !== "ENOENT") throw e;
        return undefined;
      },
    );
  for (let n = 0; ; n++) {
    try {
      await mkdir(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || n === 8) throw e;
      await wait(Math.min(200, 10 * 2 ** n));
    }
  }
  try {
    const done = await size(base + ".mp4");
    if (done !== undefined)
      return { offset: done, total: done, complete: true };
    if ((await size(base + ".length")) === undefined) return null;
    const total = Number(await readFile(base + ".length", "utf8")),
      offset = (await size(base + ".part")) ?? 0;
    if (!Number.isSafeInteger(total) || total <= offset)
      throw Error("Invalid upload state");
    return { offset, total, complete: false };
  } finally {
    await rmdir(lock);
  }
}

/** Trusted private root and authenticated, immutable asset id. One chunk per call. */
export async function appendUpload(o: {
  root: string;
  assetId: string;
  offset: number;
  total: number;
  chunk: Uint8Array;
  limits?: { maxBytes?: number };
  diskHeadroom?: number;
  signal?: AbortSignal;
}) {
  const { root, assetId, offset, total, chunk, signal } = o;
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(total) ||
    total > limits(o).maxBytes ||
    !(chunk instanceof Uint8Array) ||
    !chunk.length ||
    chunk.length > 16 * 1024 ** 2 ||
    offset + chunk.length > total
  )
    throw Error("Invalid upload chunk");
  signal?.throwIfAborted();
  const base = basePath(root, assetId),
    lock = base + ".lock",
    part = base + ".part",
    meta = base + ".length",
    input = base + ".mp4";
  await mkdir(lock);
  try {
    if (
      await stat(input).then(
        () => true,
        (e) => {
          if (e.code !== "ENOENT") throw e;
          return false;
        },
      )
    )
      throw Error("Already completed");
    const release = await reserve(root, total - offset, o.diskHeadroom ?? 0);
    try {
      if (!offset)
        await writeFile(meta, String(total), { flag: "wx", mode: 0o600 }).catch(
          (e) => {
            if (e.code !== "EEXIST") throw e;
          },
        );
      if ((await readFile(meta, "utf8")) !== String(total))
        throw Error("Changed upload length");
      const handle = await open(part, offset ? "r+" : "a+", 0o600);
      const next = offset + chunk.length;
      try {
        if ((await handle.stat()).size !== offset)
          throw Error("Stale upload offset");
        try {
          let i = 0;
          while (i < chunk.length) {
            const { bytesWritten } = await handle.write(
              chunk,
              i,
              chunk.length - i,
              offset + i,
            );
            if (!bytesWritten) throw Error("Short write");
            i += bytesWritten;
          }
          await handle.sync();
          signal?.throwIfAborted();
        } catch (e) {
          await handle.truncate(offset);
          throw e;
        }
      } finally {
        await handle.close();
      }
      if (next === total) {
        try {
          await link(part, input);
        } catch (e) {
          const h = await open(part, "r+");
          try {
            await h.truncate(offset);
          } finally {
            await h.close();
          }
          throw e;
        }
        await rm(part);
        await rm(meta);
      }
      return { offset: next, input: next === total ? input : undefined };
    } finally {
      release();
    }
  } finally {
    await rmdir(lock);
  }
}
