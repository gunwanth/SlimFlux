import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
export function invalid(message: string, code = "UPLOAD_INVALID") {
  return Object.assign(Error(message), { code, retryable: false });
}
export async function digest(path: string, signal?: AbortSignal) {
  const hash = createHash("sha512");
  for await (const block of createReadStream(path, { signal }))
    hash.update(block);
  return hash.digest("hex");
}
export function parseLength(text: string) {
  const fields = /^(?:([a-f0-9]{128}):)?([1-9][0-9]{0,15})$/.exec(text);
  return { total: Number(fields?.[2]), expected: fields?.[1] };
}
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
import { fail } from "./runtime.js";

function basePath(root: string, id: string) {
  if (
    typeof id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      id,
    )
  )
    throw invalid("Invalid upload chunk");
  return join(root, id);
}

/** Resume offset. */
export async function uploadStatus(
  root: string,
  assetId: string,
  hashPrefix = false,
) {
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
      // Windows can return EPERM while another process removes the lock.
      const code = (e as NodeJS.ErrnoException).code;
      if (
        n === 8 ||
        (code !== "EEXIST" &&
          !(process.platform === "win32" && code === "EPERM"))
      )
        throw e;
      await wait(Math.min(200, 10 * 2 ** n));
    }
  }
  try {
    const done = await size(base + ".mp4");
    if (done !== undefined)
      return { offset: done, total: done, complete: true };
    if ((await size(base + ".length")) === undefined) return null;
    const { total } = parseLength(await readFile(base + ".length", "utf8")),
      offset = (await size(base + ".part")) ?? 0;
    if (!Number.isSafeInteger(total) || total <= offset)
      throw invalid("Invalid upload state", "UPLOAD_STATE_INVALID");
    return {
      offset,
      total,
      complete: false,
      ...(hashPrefix && offset ? { sha512: await digest(base + ".part") } : {}),
    };
  } finally {
    await rmdir(lock);
  }
}

/** One authenticated chunk in a private root. */
export async function appendUpload(o: {
  root: string;
  assetId: string;
  offset: number;
  total: number;
  chunk: Uint8Array;
  expectedSha512?: string;
  limits?: { maxBytes?: number };
  diskHeadroom?: number;
  signal?: AbortSignal;
}) {
  const { root, assetId, offset, total, chunk, signal } = o;
  if (
    (o.expectedSha512 !== undefined &&
      (typeof o.expectedSha512 !== "string" ||
        !/^[a-f0-9]{128}$/.test(o.expectedSha512))) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(total) ||
    total > limits(o).maxBytes ||
    !(chunk instanceof Uint8Array) ||
    !chunk.length ||
    chunk.length > 16 * 1024 ** 2 ||
    offset + chunk.length > total
  )
    throw invalid("Invalid upload chunk");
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
      throw invalid("Already completed", "UPLOAD_COMPLETE");
    const release = await reserve(root, total - offset, o.diskHeadroom ?? 0);
    try {
      if (!offset)
        await writeFile(
          meta,
          (o.expectedSha512 ? o.expectedSha512 + ":" : "") + total,
          { flag: "wx", mode: 0o600 },
        ).catch((e) => {
          if (e.code !== "EEXIST") throw e;
        });
      const saved = parseLength(await readFile(meta, "utf8"));
      if (
        saved.total !== total ||
        (o.expectedSha512 !== undefined && saved.expected !== o.expectedSha512)
      )
        throw invalid("Changed upload length or checksum", "UPLOAD_CONFLICT");
      const handle = await open(part, offset ? "r+" : "a+", 0o600);
      const next = offset + chunk.length;
      try {
        if ((await handle.stat()).size !== offset)
          throw Object.assign(Error("Stale upload offset"), {
            code: "UPLOAD_OFFSET_MISMATCH",
            retryable: true,
          });
        try {
          let i = 0;
          while (i < chunk.length) {
            const { bytesWritten } = await handle.write(
              chunk,
              i,
              chunk.length - i,
              offset + i,
            );
            if (!bytesWritten)
              throw fail("UPLOAD_WRITE_FAILED", "Short write", true);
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
          if (saved.expected && (await digest(part, signal)) !== saved.expected)
            throw invalid(
              "Upload integrity mismatch",
              "UPLOAD_INTEGRITY_FAILED",
            );
          signal?.throwIfAborted();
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
