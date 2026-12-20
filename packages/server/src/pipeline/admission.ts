import { availableParallelism, freemem, totalmem } from "node:os";
import type { Job } from "./job.js";
import type { MediaMetadata } from "../media/metadata.js";
import type { ladder } from "../media/ladder.js";
import { fail, runtimeState } from "./runtime.js";

// Conservative scheduling estimates, not an RSS guarantee. Shared by ESM and CJS.
const state = runtimeState();
const MiB = 1048576;
export function admit(
  o: Job,
  meta: MediaMetadata,
  levels: ReturnType<typeof ladder>,
) {
  const {
    threads = 2,
    maxBatchPixels = Infinity,
    memoryBudgetMiB,
  } = o.resources ?? {};
  const limit =
    memoryBudgetMiB === undefined ? totalmem() / 2 : memoryBudgetMiB * MiB;
  const pixels = levels.map((l) => l.width * l.height);
  const largest = Math.max(...pixels);
  if (largest > maxBatchPixels)
    throw fail("INVALID_PIXEL_BUDGET", "Rendition exceeds pixel budget");
  const fixed = 128 * MiB + meta.width * meta.height * 32;
  const available = Math.min(
    limit - state.encode,
    freemem() * 0.75,
    (process.availableMemory?.() ?? Infinity) * 0.75,
  );
  const budget = Math.min(maxBatchPixels, Math.floor((available - fixed) / 96));
  if (budget < largest)
    throw fail(
      "ENCODE_CAPACITY_EXCEEDED",
      "Insufficient encoding budget",
      fixed + 96 * largest <= limit,
    );
  const batch =
    o.batchSize ??
    Math.max(1, Math.min(5, Math.floor(availableParallelism() / threads)));
  const bytes =
    fixed +
    96 *
      Math.min(
        budget,
        pixels
          .sort((a, b) => b - a)
          .slice(0, batch)
          .reduce((a, b) => a + b, 0),
      );
  state.encode += bytes;
  return {
    batch,
    budget,
    release() {
      state.encode -= bytes;
    },
  };
}
