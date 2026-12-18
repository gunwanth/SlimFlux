import type { Session, PlayerOptions, PlaybackEngine } from "./types.js";
import { observeBuffer } from "./buffer.js";
import { sessionPolicy } from "./session.js";
export type {
  Session,
  BufferSignal,
  PlayerOptions,
  PlaybackAdapter,
  PlaybackEngine,
} from "./types.js";
export async function mount(video: HTMLVideoElement, options: PlayerOptions) {
  const buffer = options.bufferSeconds ?? 12;
  if (!Number.isInteger(buffer) || buffer < 4 || buffer > 120)
    throw Error("Invalid playback buffer");
  const first = await options.refresh();
  const { manifest, lifetime, validateUrl } = sessionPolicy(
    video,
    options,
    first,
  );
  let timer: ReturnType<typeof setTimeout>,
    closed = false;
  let hls: import("hls.js").default | undefined;
  let engine: PlaybackEngine | undefined;
  const fail = () => options.onError?.(video.error);
  const stopObserving = observeBuffer(video, options);
  function destroy() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    video.ownerDocument?.removeEventListener?.("visibilitychange", wake);
    video.removeEventListener("error", fail);
    stopObserving();
    try {
      engine?.destroy();
      hls?.destroy();
    } finally {
      video.removeAttribute("src");
      video.load();
    }
  }
  let due = Infinity;
  function wake() {
    if (video.ownerDocument?.visibilityState === "visible" && Date.now() >= due)
      void renew();
  }
  async function renew() {
    if (closed || due === Infinity) return;
    due = Infinity;
    clearTimeout(timer);
    try {
      const next = await options.refresh();
      if (!closed) schedule(next);
    } catch (e) {
      if (!closed) {
        destroy();
        options.onError?.(e);
      }
    }
  }
  function schedule(session: Session) {
    const delay = Math.min(2147483647, lifetime(session) * 0.75);
    due = Date.now() + delay;
    timer = setTimeout(renew, delay);
  }
  try {
    video.crossOrigin = "use-credentials";
    video.addEventListener("error", fail);
    if (options.adapter) {
      engine = options.adapter({
        video,
        manifest,
        bufferSeconds: buffer,
        validateUrl,
        onQuality(level) {
          if (!closed) options.onQuality?.(level);
        },
        onError(error, status) {
          if (closed) return;
          if (status === 401 || status === 403 || status === 429) destroy();
          options.onError?.(error);
        },
      });
      if (closed) {
        engine.destroy();
        throw Error("Playback denied during adapter initialization");
      }
    } else if (
      (options.native ?? !globalThis.MediaSource) &&
      video.canPlayType("application/vnd.apple.mpegurl")
    )
      video.src = manifest;
    else {
      const { default: Hls } = await import("hls.js");
      if (!Hls.isSupported()) {
        if (
          options.native === false ||
          !video.canPlayType("application/vnd.apple.mpegurl")
        )
          throw Error("HLS unavailable");
        video.src = manifest;
      } else {
        hls = new Hls({
          maxBufferLength: buffer,
          maxMaxBufferLength: buffer,
          xhrSetup(xhr, url) {
            validateUrl(url);
            xhr.withCredentials = true;
          },
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (closed) return;
          if ([401, 403, 429].includes(data.response?.code ?? 0)) {
            destroy();
            options.onError?.(Error("Playback denied or rate limited"));
            return;
          }
          if (data.fatal) options.onError?.(data);
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) =>
          options.onQuality?.(data.level),
        );
        hls.attachMedia(video);
        hls.loadSource(manifest);
      }
    }
    schedule(first);
    video.ownerDocument?.addEventListener?.("visibilitychange", wake);
    return {
      destroy,
      levels: () => engine?.levels() ?? hls?.levels.map((l) => l.height) ?? [],
      quality(level: number) {
        if (
          closed ||
          (!engine && !hls) ||
          !Number.isInteger(level) ||
          level < -1 ||
          level >= (engine ? engine.levels().length : hls!.levels.length)
        )
          throw Error("Unavailable quality");
        if (engine) engine.quality(level);
        else hls!.currentLevel = level;
      },
    };
  } catch (e) {
    destroy();
    throw e;
  }
}
