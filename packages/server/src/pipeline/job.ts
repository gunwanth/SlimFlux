import { randomUUID } from "node:crypto";
import type { Encryption } from "../hls/encryption.js";
import type { Storage } from "../storage/types.js";
import type { Tools } from "../media/limits.js";
export interface Progress {
  stage: "probe" | "encode" | "publish" | "complete";
  percent: number;
  estimatedSeconds?: number;
}
export interface Resources {
  threads?: number;
  memoryBudgetMiB?: number;
  maxBatchPixels?: number;
}
export interface Job extends Tools {
  preset?: "balanced" | "quality" | "compact";
  hardwareAcceleration?: "auto" | "off";
  resources?: Resources;
  requireAtomic?: boolean;
  onProgress?: (event: Progress) => void;
  /** H.264 CRF, 18–32. */
  crf?: number;
  encoder?: "libx264" | "h264_qsv";
  /** Renditions per decode (1–5). */
  batchSize?: number;
  uploadConcurrency?: number;
  /** Per-object deadline. Custom adapters must honor the abort signal. */
  storageTimeoutMs?: number;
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
    throw Object.assign(Error("Invalid batch size"), {
      code: "INVALID_BATCH_SIZE",
      retryable: false,
    });
  const timeout = o.storageTimeoutMs;
  if (
    timeout !== undefined &&
    (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)
  )
    throw Object.assign(Error("Invalid storage timeout"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  const n = o.uploadConcurrency ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > 8)
    throw Object.assign(Error("Invalid upload concurrency"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  if (
    o.encoder !== undefined &&
    o.encoder !== "libx264" &&
    (o.encoder !== "h264_qsv" || o.crf !== undefined)
  )
    throw Object.assign(Error("Invalid encoder or CRF"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  if (o.requireAtomic && !o.storage.begin)
    throw Object.assign(Error("Transactional storage required"), {
      code: "STORAGE_TRANSACTION_REQUIRED",
      retryable: false,
    });
  const { threads = 2, maxBatchPixels = Number.MAX_SAFE_INTEGER } =
    o.resources ?? {};
  if (
    (o.resources?.memoryBudgetMiB !== undefined &&
      (!Number.isSafeInteger(o.resources.memoryBudgetMiB) ||
        o.resources.memoryBudgetMiB < 1)) ||
    !Number.isInteger(threads) ||
    threads < 1 ||
    threads > 32 ||
    !Number.isSafeInteger(maxBatchPixels) ||
    maxBatchPixels < 1
  )
    throw Object.assign(Error("Invalid resource limits"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  if (
    !["quality", "compact", "balanced"].includes(o.preset ?? "balanced") ||
    !["auto", "off"].includes(o.hardwareAcceleration ?? "off") ||
    (o.hardwareAcceleration === "auto" && o.encoder)
  )
    throw Object.assign(Error("Invalid encoding options"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  const crf =
    o.crf ?? (o.preset === "quality" ? 20 : o.preset === "compact" ? 28 : 24);
  if (!Number.isInteger(crf) || crf < 18 || crf > 32)
    throw Object.assign(Error("Expected CRF 18–32"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  const asset = o.assetId ?? randomUUID();
  if (
    typeof asset !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      asset,
    )
  )
    throw Object.assign(Error("Expected asset UUID"), {
      code: "INVALID_JOB",
      retryable: false,
    });
  return { asset, crf };
}
