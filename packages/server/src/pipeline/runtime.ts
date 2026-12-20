export interface RuntimeState {
  disk: Map<number, number>;
  encode: number;
}
const key = Symbol.for("@slimflux/video-server/runtime");
export function runtimeState(): RuntimeState {
  const g = globalThis as Record<PropertyKey, RuntimeState | undefined>;
  return (g[key] ??= { disk: new Map(), encode: 0 });
}
export function fail(
  code: string,
  message: string,
  retryable = false,
  cause?: unknown,
): Error & { code: string; retryable: boolean } {
  return Object.assign(
    Error(message, cause === undefined ? undefined : { cause }),
    { code, retryable },
  );
}
