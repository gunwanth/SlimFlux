import { stat } from "node:fs/promises";
import { runPool } from "./pipeline/pool.js";
import { fail } from "./pipeline/runtime.js";
import type { Storage } from "./index.js";
export interface S3ClientLike {
  send(command: any, options?: any): Promise<any>;
}
let awsSdk: Promise<typeof import("@aws-sdk/client-s3")> | undefined;
let fsMod: Promise<typeof import("node:fs")> | undefined;
const loadS3 = () =>
  (awsSdk ??= import("@aws-sdk/client-s3").catch((cause) => {
    awsSdk = undefined;
    throw fail("PEER_DEPENDENCY_MISSING", "Missing @aws-sdk/client-s3", false, cause);
  }));
export function s3(
  client: S3ClientLike,
  Bucket: string,
  opts: { partConcurrency?: number } = {},
): Storage {
  const partConcurrency = opts.partConcurrency ?? 1;
  if (
    !Number.isInteger(partConcurrency) ||
    partConcurrency < 1 ||
    partConcurrency > 8
  )
    throw fail("INVALID_STORAGE_CONFIG", "Invalid part concurrency");
  return {
    parallelWrites: true,
    async put(Key, file, ContentType, abortSignal) {
      abortSignal?.throwIfAborted();
      const [
        {
          PutObjectCommand,
          CreateMultipartUploadCommand,
          UploadPartCommand,
          CompleteMultipartUploadCommand,
          AbortMultipartUploadCommand,
        },
        { createReadStream },
      ] = await Promise.all([loadS3(), (fsMod ??= import("node:fs"))]);
      const { size } = await stat(file);
      const base = { Bucket, Key };
      const options = { abortSignal };
      const partSize = Math.max(8 * 1024 * 1024, Math.ceil(size / 10000));
      if (size <= partSize) {
        await client.send(
          new PutObjectCommand({
            ...base,
            ContentType,
            Body: createReadStream(file),
            ContentLength: size,
            IfNoneMatch: "*",
          }),
          options,
        );
        return;
      }
      const { UploadId } = await client.send(
        new CreateMultipartUploadCommand({ ...base, ContentType }),
        options,
      );
      if (!UploadId) throw fail("STORAGE_WRITE_FAILED", "Missing multipart ID");
      const upload = { ...base, UploadId };
      try {
        const parts: { start: number; end: number; PartNumber: number }[] = [];
        for (let start = 0; start < size; start += partSize) {
          parts.push({
            start,
            end: Math.min(start + partSize, size) - 1,
            PartNumber: parts.length + 1,
          });
        }
        const Parts = new Array<{ PartNumber: number; ETag: string }>(
          parts.length,
        );
        await runPool(
          parts,
          partConcurrency,
          async ({ start, end, PartNumber }, i) => {
            const { ETag } = await client.send(
              new UploadPartCommand({
                ...upload,
                PartNumber,
                Body: createReadStream(file, { start, end }),
                ContentLength: end - start + 1,
              }),
              options,
            );
            if (!ETag) throw fail("STORAGE_WRITE_FAILED", "Missing part ETag");
            Parts[i] = { PartNumber, ETag };
          },
        );
        await client.send(
          new CompleteMultipartUploadCommand({
            ...upload,
            IfNoneMatch: "*",
            MultipartUpload: { Parts },
          }),
          options,
        );
      } catch (e) {
        await client
          .send(new AbortMultipartUploadCommand(upload))
          .catch(() => {});
        throw e;
      }
    },
  };
}
export function r2(
  account: string,
  bucket: string,
  credentials: { accessKeyId: string; secretAccessKey: string },
): Storage {
  if (!/^[a-f0-9]{32}$/.test(account))
    throw fail("INVALID_STORAGE_CONFIG", "Invalid R2 account");
  const config = {
    endpoint: "https://" + account + ".r2.cloudflarestorage.com",
    region: "auto",
    credentials: { ...credentials },
    requestChecksumCalculation: "WHEN_REQUIRED" as const,
  };
  let storage: Promise<Storage> | undefined;
  return {
    parallelWrites: true,
    async put(...args) {
      storage ??= loadS3().then(({ S3Client }) =>
        s3(new S3Client(config), bucket),
      );
      try {
        return await (await storage).put(...args);
      } catch (e) {
        if ((e as { code?: string })?.code === "PEER_DEPENDENCY_MISSING")
          storage = undefined;
        throw e;
      }
    },
  };
}
