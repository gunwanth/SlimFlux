import { randomUUID } from "node:crypto";
import type { Encryption } from "../hls/encryption.js";
import type { Storage } from "../storage/types.js";
import type { Tools } from "../media/limits.js";
export interface Job extends Tools {
  /** H.264 constant rate factor. Higher values trade quality for size. */
  crf?: number;
  encoder?: "libx264" | "h264_qsv";
  /** Number of renditions sharing one FFmpeg decode. Defaults to one. */
  batchSize?: number;
  uploadConcurrency?: number;
  stagingRoot?: string;
  onPlan?: (count: number) => void;
  input: string;
  storage: Storage;
  assetId?: string;
  encryption?: Encryption;
}
export function validateJob(o: Omit<Job, "input">) {
  if (
    !Number.isInteger(o.batchSize ?? 1) ||
    (o.batchSize ?? 1) < 1 ||
    (o.batchSize ?? 1) > 5
  )
    throw Error("Invalid batch size");
  const n = o.uploadConcurrency ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > 8)
    throw Error("Invalid upload concurrency");
  if (
    o.encoder !== undefined &&
    o.encoder !== "libx264" &&
    (o.encoder !== "h264_qsv" || o.crf !== undefined)
  )
    throw Error("Invalid encoder or CRF");
  const crf = o.crf ?? 24;
  if (!Number.isInteger(crf) || crf < 18 || crf > 32)
    throw Error("Expected CRF 18–32");
  const asset = o.assetId ?? randomUUID();
  if (
    typeof asset !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      asset,
    )
  )
    throw Error("Expected asset UUID");
  return { asset, crf };
}
