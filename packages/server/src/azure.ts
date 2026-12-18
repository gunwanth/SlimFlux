import type { ContainerClient } from "@azure/storage-blob";
import { open, stat, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Storage } from "./index.js";
// Adapted from Thinkova backend/recordings/azure-blocks.ts.
export function azure(container: ContainerClient): Storage {
  return {
    async put(name, file, type, abortSignal) {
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
      const ids: string[] = [];
      const handle = await open(file, "r");
      try {
        const { size } = await handle.stat();
        // Azure allows 50,000 committed blocks. Keep large inputs within that bound.
        const blockSize = Math.max(2 * 1024 ** 2, Math.ceil(size / 50000));
        for (let pos = 0; pos < size;) {
          abortSignal?.throwIfAborted();
          const bytes = Buffer.alloc(Math.min(blockSize, size - pos));
          let offset = 0;
          while (offset < bytes.length) {
            const { bytesRead } = await handle.read(
              bytes,
              offset,
              bytes.length - offset,
              pos + offset,
            );
            if (!bytesRead) throw Error("Source truncated");
            offset += bytesRead;
          }
          const index = Buffer.alloc(4);
          index.writeUInt32BE(ids.length);
          const id = Buffer.concat([
            index,
            createHash("sha256").update(bytes).digest(),
          ]).toString("base64");
          ids.push(id);
          if (confirmed.get(id) !== bytes.length)
            await client.stageBlock(id, bytes, bytes.length, {
              abortSignal,
              transactionalContentMD5: createHash("md5").update(bytes).digest(),
            });
          pos += bytes.length;
        }
        await client.commitBlockList(ids, {
          abortSignal,
          conditions: { ifNoneMatch: "*" },
          blobHTTPHeaders: { blobContentType: type },
        });
        if (
          (await client.getProperties({ abortSignal })).contentLength !== size
        )
          throw Error("Azure size mismatch");
      } finally {
        await handle.close();
      }
    },
  };
}
