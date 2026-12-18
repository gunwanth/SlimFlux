import { stat } from "node:fs/promises";
import { join } from "node:path";
// RFC 8216 section 4.1. Measure muxed media after optional AES padding.
export async function variantRates(dir: string, playlist: string) {
  const target = Number(playlist.match(/^#EXT-X-TARGETDURATION:(\d+)/m)?.[1]);
  const window: { bits: number; seconds: number }[] = [];
  let bits = 0,
    seconds = 0,
    peak = 0,
    windowDuration = 0;
  if (!(target >= 0)) throw Error("Invalid HLS target duration");
  for (const match of playlist.matchAll(
    /^#EXTINF:([\d.]+),[^\n]*\n(seg\d+\.m4s)\r?$/gm,
  )) {
    const duration = Number(match[1]);
    if (!(duration > 0)) throw Error("Invalid HLS segment duration");
    const size = (await stat(join(dir, match[2]))).size * 8;
    bits += size;
    seconds += duration;
    window.push({ bits: size, seconds: duration });
    windowDuration += duration;
    while (window.length && windowDuration > 1.5 * target + 1e-8)
      windowDuration -= window.shift()!.seconds;
    let span = 0,
      total = 0;
    for (let i = window.length - 1; i >= 0; i--) {
      span += window[i].seconds;
      total += window[i].bits;
      if (span >= 0.5 * target) peak = Math.max(peak, total / span);
    }
  }
  if (!seconds || !bits) throw Error("Missing HLS segment measurements");
  return {
    peak: Math.ceil(peak || bits / seconds),
    average: Math.round(bits / seconds),
  };
}
