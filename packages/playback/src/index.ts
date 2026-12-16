export interface Session {
  manifest: string;
  expiresAt: number;
}
export interface BufferSignal {
  state: "startup" | "buffering" | "playing";
  position: number;
  bufferedSeconds: number;
  waitMs: number;
  droppedFrames?: number;
}
export interface PlayerOptions {
  refresh: () => Promise<Session>;
  onError?: (error: unknown) => void;
  onQuality?: (level: number) => void;
  onBuffer?: (signal: BufferSignal) => void;
  native?: boolean;
}
export async function mount(video: HTMLVideoElement, options: PlayerOptions) {
  const first = await options.refresh();
  let timer: ReturnType<typeof setTimeout>,
    closed = false;
  let hls: import("hls.js").default | undefined;
  const fail = () => options.onError?.(video.error);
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
  function destroy() {
    closed = true;
    clearTimeout(timer);
    video.removeEventListener("error", fail);
    video.removeEventListener("waiting", waiting);
    video.removeEventListener("playing", playing);
    video.removeEventListener("pause", reset);
    video.removeEventListener("seeking", reset);
    hls?.destroy();
    video.removeAttribute("src");
    video.load();
  }
  function schedule(session: Session) {
    const remaining = session.expiresAt - Date.now();
    if (
      !Number.isFinite(remaining) ||
      remaining <= 0 ||
      session.manifest !== first.manifest
    )
      throw Error("Expired or changed session");
    timer = setTimeout(
      async () => {
        try {
          const next = await options.refresh();
          if (!closed) schedule(next);
        } catch (e) {
          if (!closed) {
            destroy();
            options.onError?.(e);
          }
        }
      },
      Math.min(2147483647, remaining * 0.75),
    );
  }
  try {
    video.crossOrigin = "use-credentials";
    video.addEventListener("error", fail);
    if (
      (options.native ?? !globalThis.MediaSource) &&
      video.canPlayType("application/vnd.apple.mpegurl")
    )
      video.src = first.manifest;
    else {
      const { default: Hls } = await import("hls.js");
      if (!Hls.isSupported()) {
        if (
          options.native === false ||
          !video.canPlayType("application/vnd.apple.mpegurl")
        )
          throw Error("HLS unavailable");
        video.src = first.manifest;
      } else {
        hls = new Hls({
          xhrSetup(xhr) {
            xhr.withCredentials = true;
          },
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) options.onError?.(data);
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) =>
          options.onQuality?.(data.level),
        );
        hls.attachMedia(video);
        hls.loadSource(first.manifest);
      }
    }
    schedule(first);
    return {
      destroy,
      levels: () => hls?.levels.map((l) => l.height) ?? [],
      quality(level: number) {
        if (
          !hls ||
          !Number.isInteger(level) ||
          level < -1 ||
          level >= hls.levels.length
        )
          throw Error("Unavailable quality");
        hls.currentLevel = level;
      },
    };
  } catch (e) {
    destroy();
    throw e;
  }
}
