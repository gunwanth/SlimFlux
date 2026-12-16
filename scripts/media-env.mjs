// Only workspace demos and checks load local paths. Published SDKs use their
// caller's explicit options, environment or PATH.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

let local = {};
try {
  local = parseEnv(readFileSync(new URL("../.env.media", import.meta.url), "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
for (const key of ["FFMPEG_PATH", "FFPROBE_PATH"]) {
  if (!process.env[key] && local[key]) process.env[key] = local[key];
}
