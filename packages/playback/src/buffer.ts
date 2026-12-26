import type { BufferSignal, PlayerOptions } from "./types.js";
export function bufferedEnd(video: HTMLVideoElement, pad = 0) {
  const position = video.currentTime;
  const ranges = video.buffered;
  for (let i = 0; i < ranges.length; i++)
    if (ranges.start(i) <= position + pad && position <= ranges.end(i))
      return ranges.end(i);
  return position;
}
export function observeBuffer(
  video: HTMLVideoElement,
  options: PlayerOptions,
  start: number,
  level: () => number | undefined,
) {
  let closed = false;
  let started = false;
  let since: number | undefined;
  let firstPlay: number | undefined,
    stalls = 0,
    active = 0,
    playingAt: number | undefined;
  function metrics(state: BufferSignal["state"], waitMs: number) {
    const t = performance.now();
    if (playingAt !== undefined) active += t - playingAt;
    playingAt = undefined;
    if (state === "playing") {
      if (firstPlay === undefined) firstPlay = t;
      else stalls += waitMs;
      playingAt = t;
    }
    options.onMetrics?.({
      startupMs: firstPlay === undefined ? undefined : firstPlay - start,
      droppedFrames: video.getVideoPlaybackQuality?.().droppedVideoFrames,
      rebufferRatio: stalls / Math.max(1, active + stalls),
      level: level(),
    });
  }
  function emit(state: BufferSignal["state"], waitMs: number) {
    if (closed) return;
    if (options.onMetrics) metrics(state, waitMs);
    if (!options.onBuffer) return;
    const position = video.currentTime;
    const bufferedSeconds = Math.max(0, bufferedEnd(video) - position);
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
    if (playingAt !== undefined) active += performance.now() - playingAt;
    playingAt = undefined;
    started = false;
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
