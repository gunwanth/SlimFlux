import {
  S3Client,
  PutObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import type { Storage } from "./index.js";
export function s3(client: S3Client, Bucket: string): Storage {
  return {
    async put(Key, file, ContentType, abortSignal) {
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
      if (!UploadId) throw Error("Missing multipart ID");
      const upload = { ...base, UploadId };
      try {
        const Parts: { PartNumber: number; ETag: string }[] = [];
        for (let start = 0; start < size; start += partSize) {
          const end = Math.min(start + partSize, size) - 1,
            PartNumber = Parts.length + 1;
          const { ETag } = await client.send(
            new UploadPartCommand({
              ...upload,
              PartNumber,
              Body: createReadStream(file, { start, end }),
              ContentLength: end - start + 1,
            }),
            options,
          );
          if (!ETag) throw Error("Missing part ETag");
          Parts.push({ PartNumber, ETag });
        }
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
) {
  if (!/^[a-f0-9]{32}$/.test(account)) throw Error("Invalid R2 account");
  return s3(
    new S3Client({
      endpoint: "https://" + account + ".r2.cloudflarestorage.com",
      region: "auto",
      credentials,
      requestChecksumCalculation: "WHEN_REQUIRED",
    }),
    bucket,
  );
}
