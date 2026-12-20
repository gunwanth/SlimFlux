import { fail } from "../pipeline/runtime.js";
export interface Tools {
  limits?: { maxBytes?: number; maxSeconds?: number; maxPixels?: number };
  ffmpeg?: string;
  ffprobe?: string;
  signal?: AbortSignal;
}
export const DEFAULT_MAX_BYTES = 100 * 1024 ** 3;
export function limits(o: Tools) {
  const {
    maxBytes = DEFAULT_MAX_BYTES,
    maxSeconds = 21600,
    maxPixels = 8192 * 4320,
  } = o.limits ?? {};
  if (
    ![maxBytes, maxSeconds, maxPixels].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    )
  )
    throw fail("INVALID_MEDIA_LIMITS", "Invalid media limits");
  return { maxBytes, maxSeconds, maxPixels };
}
