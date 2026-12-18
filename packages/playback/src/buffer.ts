import type { BufferSignal, PlayerOptions } from "./types.js";
export function observeBuffer(video: HTMLVideoElement, options: PlayerOptions) {
  let closed = false;
  let started = false;
  let since: number | undefined;
  function emit(state: BufferSignal["state"], waitMs: number) {
    if (!options.onBuffer || closed) return;
    const position = video.currentTime;
    const ranges = video.buffered;
    let bufferedSeconds = 0;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= position && position <= ranges.end(i))
        bufferedSeconds = ranges.end(i) - position;
    }
    options.onBuffer({
      state,
      position,
      bufferedSeconds,
      waitMs,
      droppedFrames: video.getVideoPlaybackQuality?.().droppedVideoFrames,
    });
  }
  function waiting() {
    if (video.seeking || video.paused || since !== undefined) return;
    since = performance.now();
    emit(started ? "buffering" : "startup", 0);
  }
  function playing() {
    if (started && since === undefined) return;
    const elapsed = since === undefined ? 0 : performance.now() - since;
    since = undefined;
    started = true;
    emit("playing", elapsed);
  }
  function reset() {
    since = undefined;
  }
  video.addEventListener("waiting", waiting);
  video.addEventListener("playing", playing);
  video.addEventListener("pause", reset);
  video.addEventListener("seeking", reset);
  return () => {
    closed = true;
    video.removeEventListener("waiting", waiting);
    video.removeEventListener("playing", playing);
    video.removeEventListener("pause", reset);
    video.removeEventListener("seeking", reset);
  };
}
