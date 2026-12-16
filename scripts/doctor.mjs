import "./media-env.mjs";
import { doctor } from "@slimflux/video-server";

try {
  console.log(await doctor());
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  console.error(
    "Could not launch " +
      error.path +
      ". Run npm install --include=optional or set FFMPEG_PATH and FFPROBE_PATH for this platform.",
  );
  process.exitCode = 1;
}
