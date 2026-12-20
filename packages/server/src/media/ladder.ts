import { fail } from "../pipeline/runtime.js";
export function ladder(width: number, height: number) {
  if (![width, height].every((n) => Number.isSafeInteger(n) && n >= 2))
    throw fail("INVALID_MEDIA_DIMENSIONS", "Invalid dimensions");
  const max = Math.min(1080, height, (1920 * height) / width);
  return [
    ...new Set(
      [240, 360, 480, 720, 1080].map(
        (h) => Math.floor(Math.min(h, max) / 2) * 2,
      ),
    ),
  ].map((h) => {
    const w = Math.floor((width * h) / height / 2) * 2;
    if (w < 2 || h < 2)
      throw fail("INVALID_MEDIA_DIMENSIONS", "Unsupported aspect ratio");
    return {
      height: h,
      width: w,
      kbps: Math.max(320, Math.round(w * h * 0.0026)),
    };
  });
}
