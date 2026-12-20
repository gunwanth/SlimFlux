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
export interface PlaybackEngine {
  destroy(): void;
  levels(): number[];
  quality(level: number): void;
}
/** Trusted host adapter. Validate each playlist, fragment and key URL before sending credentials. */
export type PlaybackAdapter = (context: {
  video: HTMLVideoElement;
  manifest: string;
  bufferSeconds: number;
  validateUrl: (url: string) => string;
  onQuality: (level: number) => void;
  onError: (error: unknown, status?: number) => void;
}) => PlaybackEngine;
export interface PlaybackMetrics {
  startupMs?: number;
  droppedFrames?: number;
  rebufferRatio: number;
  level?: number;
}
export interface PlayerOptions {
  signal?: AbortSignal;
  abr?: { strategy?: "balanced" | "conservative"; maxHeight?: number };
  retry?: { attempts: number; backoff?: "exponential" | "linear" };
  onMetrics?: (metrics: PlaybackMetrics) => void;

  adapter?: PlaybackAdapter;
  /** Exact additional HTTPS origins trusted for credentialed playlists and segments. */
  allowedOrigins?: readonly string[];
  refresh: () => Promise<Session>;
  onError?: (error: unknown) => void;
  onQuality?: (level: number) => void;
  onBuffer?: (signal: BufferSignal) => void;
  /** hls.js forward buffer target in seconds, 4–120. Defaults to 12. */
  bufferSeconds?: number;
  native?: boolean;
}
