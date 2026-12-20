import { stat } from "node:fs/promises";
import { join } from "node:path";
import { runPool } from "../pipeline/pool.js";
import { fail } from "../pipeline/runtime.js";
// RFC 8216 section 4.1. Measure muxed media after optional AES padding.
export async function variantRates(dir: string, playlist: string) {
  const target = Number(playlist.match(/^#EXT-X-TARGETDURATION:(\d+)/m)?.[1]);
  if (!(target > 0))
    throw fail("INCOMPLETE_HLS", "Invalid HLS target duration");
  const entries: { duration: number; file: string }[] = [];
  for (const match of playlist.matchAll(
    /^#EXTINF:([\d.]+),[^\n]*\n(seg\d+\.m4s)\r?$/gm,
  )) {
    const duration = Number(match[1]);
    if (!(duration > 0))
      throw fail("INCOMPLETE_HLS", "Invalid HLS segment duration");
    entries.push({ duration, file: match[2] });
  }
  const sizes = new Array<number>(entries.length);
  await runPool(entries, 8, async (entry, i) => {
    sizes[i] = (await stat(join(dir, entry.file))).size * 8;
  });
  const window: { bits: number; seconds: number }[] = [];
  let bits = 0,
    seconds = 0,
    peak = 0,
    windowDuration = 0;
  for (let i = 0; i < entries.length; i++) {
    const duration = entries[i].duration,
      size = sizes[i];
    bits += size;
    seconds += duration;
    window.push({ bits: size, seconds: duration });
    windowDuration += duration;
    while (window.length && windowDuration > 1.5 * target + 1e-8)
      windowDuration -= window.shift()!.seconds;
    let span = 0,
      total = 0;
    for (let j = window.length - 1; j >= 0; j--) {
      span += window[j].seconds;
      total += window[j].bits;
      if (span >= 0.5 * target) peak = Math.max(peak, total / span);
    }
  }
  if (!seconds || !bits)
    throw fail("INCOMPLETE_HLS", "Missing HLS segment measurements");
  return {
    bytes: new Map(entries.map((e, i) => [e.file, sizes[i] / 8])),
    peak: Math.ceil(peak || bits / seconds),
    average: Math.round(bits / seconds),
  };
}
