import { stat, statfs } from "node:fs/promises";
import { fail, runtimeState } from "./runtime.js";

// Process-local admission control. Other writers still require volume quotas.
const reserved = runtimeState().disk;
export async function reserve(root: string, bytes: number, headroom: number) {
  if (!Number.isSafeInteger(headroom) || headroom < 0)
    throw fail("INVALID_JOB", "Invalid disk headroom");
  const { dev } = await stat(root);
  const fs = await statfs(root, { bigint: true });
  const used = reserved.get(dev) ?? 0;
  if (BigInt(used) + BigInt(bytes) + BigInt(headroom) > fs.bavail * fs.bsize)
    throw fail("DISK_CAPACITY_EXCEEDED", "Insufficient staging space", true);
  reserved.set(dev, used + bytes);
  return () => {
    const left = reserved.get(dev)! - bytes;
    if (left) reserved.set(dev, left);
    else reserved.delete(dev);
  };
}
