import type { ContainerClient } from "@azure/storage-blob";
import { open, stat, readFile } from "node:fs/promises";
import { runPool } from "./pipeline/pool.js";
import { fail } from "./pipeline/runtime.js";
import type { Storage } from "./index.js";
let cryptoMod: Promise<typeof import("node:crypto")> | undefined;
// Adapted from Thinkova backend/recordings/azure-blocks.ts.
export function azure(
  container: ContainerClient,
  opts: { blockConcurrency?: number } = {},
): Storage {
  const blockConcurrency = opts.blockConcurrency ?? 1;
  if (
    !Number.isInteger(blockConcurrency) ||
    blockConcurrency < 1 ||
    blockConcurrency > 4
  )
    throw fail("INVALID_STORAGE_CONFIG", "Invalid block concurrency");
  return {
    parallelWrites: true,
    async put(name, file, type, abortSignal) {
      const { createHash } = await (cryptoMod ??= import("node:crypto"));
      const client = container.getBlockBlobClient(name);
      if ((await stat(file)).size <= 2 * 1024 ** 2) {
        const bytes = await readFile(file, { signal: abortSignal });
        await client.upload(bytes, bytes.length, {
          abortSignal,
          conditions: { ifNoneMatch: "*" },
          blobHTTPHeaders: { blobContentType: type },
          transactionalContentMD5: createHash("md5").update(bytes).digest(),
        });
        return;
      }
      const confirmed = new Map<string, number>();
      try {
        const list = await client.getBlockList("uncommitted", { abortSignal });
        for (const block of list.uncommittedBlocks ?? [])
          confirmed.set(block.name, block.size);
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
      }
      const handle = await open(file, "r");
      try {
        const { size } = await handle.stat();
        // Azure allows 50,000 committed blocks. Keep large inputs within that bound.
        const blockSize = Math.max(2 * 1024 ** 2, Math.ceil(size / 50000));
        const blocks: { pos: number; length: number }[] = [];
        for (let pos = 0; pos < size; pos += blockSize)
          blocks.push({ pos, length: Math.min(blockSize, size - pos) });
        const ids = new Array<string>(blocks.length);
        await runPool(blocks, blockConcurrency, async ({ pos, length }, idx) => {
          abortSignal?.throwIfAborted();
          const bytes = Buffer.alloc(length);
          let offset = 0;
          while (offset < length) {
            const { bytesRead } = await handle.read(
              bytes,
              offset,
              length - offset,
              pos + offset,
            );
            if (!bytesRead)
              throw fail("STORAGE_WRITE_FAILED", "Source truncated");
            offset += bytesRead;
          }
          const index = Buffer.alloc(4);
          index.writeUInt32BE(idx);
          const id = Buffer.concat([
            index,
            createHash("sha256").update(bytes).digest(),
          ]).toString("base64");
          ids[idx] = id;
          if (confirmed.get(id) !== length)
            await client.stageBlock(id, bytes, length, {
              abortSignal,
              transactionalContentMD5: createHash("md5").update(bytes).digest(),
            });
        });
        await client.commitBlockList(ids, {
          abortSignal,
          conditions: { ifNoneMatch: "*" },
          blobHTTPHeaders: { blobContentType: type },
        });
        if (
          (await client.getProperties({ abortSignal })).contentLength !== size
        )
          throw fail("STORAGE_WRITE_FAILED", "Azure size mismatch");
      } finally {
        await handle.close();
      }
    },
  };
}
