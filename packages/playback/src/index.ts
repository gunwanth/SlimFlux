import type { Session, PlayerOptions, PlaybackEngine } from "./types.js";
import { observeBuffer } from "./buffer.js";
import { sessionPolicy } from "./session.js";
export type {
  Session,
  BufferSignal,
  PlaybackMetrics,
  PlayerOptions,
  PlaybackAdapter,
  PlaybackEngine,
} from "./types.js";
function failure(code: string, message = code) {
  return Object.assign(Error(message), { code, retryable: false });
}
export async function mount(video: HTMLVideoElement, options: PlayerOptions) {
  const buffer = options.bufferSeconds ?? 12;
  if (!Number.isInteger(buffer) || buffer < 4 || buffer > 120)
    throw failure("INVALID_BUFFER", "Invalid playback buffer");
  const { signal, retry, abr } = options;
  const cap = abr?.maxHeight ?? Infinity;
  if (
    abr &&
    (!["balanced", "conservative"].includes(abr.strategy ?? "balanced") ||
      (abr.maxHeight !== undefined && (!Number.isSafeInteger(cap) || cap < 1)))
  )
    throw failure("INVALID_ABR_POLICY", "Invalid ABR policy");
  if (
    retry &&
    (!Number.isInteger(retry.attempts) ||
      retry.attempts < 0 ||
      retry.attempts > 10 ||
      !["linear", "exponential"].includes(retry.backoff ?? "exponential"))
  )
    throw failure("INVALID_RETRY_POLICY", "Invalid retry policy");
  signal?.throwIfAborted();
  const start = performance.now();
  let first: Session;
  try {
    first = await options.refresh();
  } catch {
    signal?.throwIfAborted();
    throw failure("SESSION_INITIALIZATION_FAILED");
  }
  signal?.throwIfAborted();
  const { manifest, lifetime, validateUrl } = sessionPolicy(
    video,
    options,
    first,
  );
  let timer: ReturnType<typeof setTimeout>,
    closed = false;
  let hls: import("hls.js").default | undefined;
  let engine: PlaybackEngine | undefined;
  function stop(code: string, status?: number) {
    if (closed) return;
    destroy();
    options.onError?.(
      Object.assign(Error(code), { code, status, retryable: false }),
    );
  }
  const fail = () => stop("MEDIA_FAILED");
  let level: number | undefined;
  const qualityChanged = (index: number) => {
    if (!closed) {
      level = index;
      options.onQuality?.(index);
    }
  };
  const stopObserving = observeBuffer(video, options, start, () => level);
  signal?.addEventListener("abort", destroy, { once: true });
  function destroy() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", destroy);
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
        stop("SESSION_REFRESH_FAILED");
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
        onQuality: qualityChanged,
        onError(error, status) {
          if (closed) return;
          if (status === 401 || status === 403 || status === 429) destroy();
          options.onError?.(error);
        },
      });
      if (closed) {
        engine.destroy();
        throw failure(
          "PLAYBACK_DENIED",
          "Playback denied during adapter initialization",
        );
      }
    } else if (
      (options.native ?? !globalThis.MediaSource) &&
      video.canPlayType("application/vnd.apple.mpegurl")
    )
      video.src = manifest;
    else {
      const { default: Hls } = await import("hls.js").catch(() => {
        throw failure("ENGINE_UNAVAILABLE");
      });
      signal?.throwIfAborted();
      if (!Hls.isSupported()) {
        if (
          options.native === false ||
          !video.canPlayType("application/vnd.apple.mpegurl")
        )
          throw failure("ENGINE_UNAVAILABLE", "HLS unavailable");
        video.src = manifest;
      } else {
        const config: Partial<import("hls.js").HlsConfig> = {};
        if (abr?.strategy === "conservative") {
          config.abrBandWidthFactor = 0.75;
          config.abrBandWidthUpFactor = 0.55;
        }
        if (retry) {
          const rule: import("hls.js").RetryConfig = {
            maxNumRetry: retry.attempts,
            retryDelayMs: 500,
            maxRetryDelayMs: 8000,
            backoff: retry.backoff ?? "exponential",
            shouldRetry: (_, count, timeout, response, allowed) =>
              count < retry.attempts &&
              allowed &&
              ![401, 403, 429].includes(response?.code ?? 0),
          };
          for (const key of [
            "manifestLoadPolicy",
            "playlistLoadPolicy",
            "fragLoadPolicy",
            "keyLoadPolicy",
          ] as const) {
            config[key] = {
              default: {
                ...Hls.DefaultConfig[key].default,
                timeoutRetry: rule,
                errorRetry: rule,
              },
            };
          }
        }
        hls = new Hls({
          ...config,
          maxBufferLength: buffer,
          maxMaxBufferLength: buffer,
          xhrSetup(xhr, url) {
            validateUrl(url);
            xhr.withCredentials = true;
          },
        });
        // Detect a severe throughput drop while the current fragment is still loading.
        if (abr?.strategy === "conservative") {
          let check: ReturnType<typeof setInterval>;
          hls.on(Hls.Events.DESTROYING, () => clearInterval(check));
          hls.on(Hls.Events.FRAG_LOADING, (_, { frag }) => {
            if (frag.type !== "main") return;
            clearInterval(check);
            if (frag.level < 1 || frag.sn === "initSegment") return;
            const started = performance.now();
            check = setInterval(() => {
              const s = frag.stats;
              if (
                closed ||
                !hls?.autoLevelEnabled ||
                s.aborted ||
                s.loading.end
              ) {
                clearInterval(check);
                return;
              }
              if (video.paused || video.seeking || !s.loaded) return;
              const elapsed = performance.now() - (s.loading.first || started);
              if (elapsed < 120) return;
              const rate = (s.loaded * 8000) / elapsed;
              if (rate < (hls.levels[frag.level]?.bitrate ?? 0) * 0.55) {
                clearInterval(check);
                hls.nextAutoLevel = 0;
                hls.nextLevel = -1;
                hls.bandwidthEstimate = rate;
                if (!s.aborted) {
                  frag.abortRequests();
                  hls.trigger(Hls.Events.FRAG_LOAD_EMERGENCY_ABORTED, {
                    frag,
                    part: null,
                    stats: s,
                  });
                }
              }
            }, 150);
          });
        }
        if (cap !== Infinity)
          hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (closed || !hls) return;
            let index = -1;
            for (const l of hls.levels) {
              if (l.height > cap) break;
              index++;
            }
            if (index < 0) {
              stop("QUALITY_UNAVAILABLE");
              return;
            }
            hls.autoLevelCapping = index;
          });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (closed) return;
          if ([401, 403, 429].includes(data.response?.code ?? 0)) {
            stop(
              data.response?.code === 429 ? "RATE_LIMITED" : "PLAYBACK_DENIED",
              data.response?.code,
            );
            return;
          }
          if (data.fatal)
            stop(
              data.type === Hls.ErrorTypes.NETWORK_ERROR
                ? "NETWORK_FAILED"
                : "MEDIA_FAILED",
              data.response?.code,
            );
        });
        hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) =>
          qualityChanged(data.level),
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
          (level >= 0 && !engine && (hls?.levels[level]?.height ?? 0) > cap) ||
          level >= (engine ? engine.levels().length : hls!.levels.length)
        )
          throw Object.assign(Error("Unavailable quality"), {
            code: "QUALITY_UNAVAILABLE",
            retryable: false,
          });
        if (engine) engine.quality(level);
        else hls!.currentLevel = level;
      },
    };
  } catch (e) {
    destroy();
    throw e;
  }
}
