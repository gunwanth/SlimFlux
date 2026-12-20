import { mkdtemp, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pipeline } from "node:stream/promises";
import { limits } from "../media/limits.js";
import { validateJob, type Job } from "./job.js";
import { reserve } from "./capacity.js";
export type UploadJob = Omit<Job, "input"> & {
  body: AsyncIterable<Uint8Array>;
  contentLength?: number;
  diskHeadroom?: number;
};
export async function stageUpload<T>(
  o: UploadJob,
  processVideo: (job: Job) => Promise<T>,
) {
  const { asset } = validateJob(o);
  const { maxBytes } = limits(o);
  const length = o.contentLength;
  if (
    length !== undefined &&
    (!Number.isSafeInteger(length) || length <= 0 || length > maxBytes)
  )
    throw Object.assign(
      Error("Invalid upload length or input exceeds byte limit"),
      { code: "UPLOAD_LIMIT_EXCEEDED", retryable: false },
    );
  o.signal?.throwIfAborted();
  const root = o.stagingRoot ?? tmpdir();
  const release = await reserve(root, length ?? 0, o.diskHeadroom ?? 0);
  try {
    const dir = await mkdtemp(join(root, "slimflux-upload-"));
    const input = join(dir, "source");
    try {
      let count = 0;
      let available = 0;
      let releaseWindow: (() => void) | undefined;
      try {
        await pipeline(
          o.body,
          async function* (source) {
            for await (const chunk of source) {
              if (!(chunk instanceof Uint8Array))
                throw Object.assign(Error("Expected binary video data"), {
                  code: "UPLOAD_INVALID",
                  retryable: false,
                });
              count += chunk.byteLength;
              if (count > maxBytes || (length !== undefined && count > length))
                throw Object.assign(
                  Error("Input exceeds byte limit or declared length"),
                  { code: "UPLOAD_LIMIT_EXCEEDED", retryable: false },
                );
              if (length === undefined && count > available) {
                const size = Math.min(
                  maxBytes - available,
                  Math.max(count - available, 8 * 1024 ** 2),
                );
                releaseWindow?.();
                releaseWindow = undefined;
                releaseWindow = await reserve(root, size, o.diskHeadroom ?? 0);
                available += size;
              }
              yield chunk;
            }
          },
          createWriteStream(input, { flags: "wx", mode: 0o600 }),
          { signal: o.signal },
        );
      } finally {
        releaseWindow?.();
      }
      if (!count || (length !== undefined && count !== length))
        throw Object.assign(Error("Incomplete upload"), {
          code: "UPLOAD_INVALID",
          retryable: false,
        });
      return await processVideo({ ...o, assetId: asset, input });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}
