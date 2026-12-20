export type RequestGuard = (
  request: Request,
  next: () => Promise<Response>,
) => Promise<Response>;
export interface RateOptions {
  /** Resolve from a trusted transport or verified gateway, never a raw forwarded header. */
  clientKey: (request: Request) => string | null | undefined;
  windowMs?: number;
  maxFailures?: number;
  maxRequests?: number;
  maxClients?: number;
  now?: () => number;
}

function reject(status: number, ms = 0) {
  const headers = new Headers({ "Cache-Control": "private, no-store" });
  if (ms) headers.set("Retry-After", String(Math.max(1, Math.ceil(ms / 1000))));
  return new Response(null, { status, headers });
}

// One insertion-ordered window per client. Never evict an active penalty.
export function rateLimit({
  clientKey,
  windowMs = 60000,
  maxFailures = 10,
  maxRequests = 300,
  maxClients = 10000,
  now = Date.now,
}: RateOptions): RequestGuard {
  if (
    typeof clientKey !== "function" ||
    typeof now !== "function" ||
    ![windowMs, maxFailures, maxRequests, maxClients].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    windowMs > 86400000 ||
    maxClients > 1000000
  )
    throw Object.assign(Error("Invalid rate limits"), {
      code: "INVALID_RATE_LIMIT",
      retryable: false,
    });
  const clients = new Map<
    string,
    { end: number; requests: number; failures: number; pending: number }
  >();
  let last = 0;
  return async (request, next) => {
    const id = clientKey(request);
    if (typeof id !== "string" || id.length > 256 || !id.trim())
      return reject(403);
    const time = (last = Math.max(last, now()));
    if (!Number.isSafeInteger(time)) return reject(503, 1000);
    for (const [key, bucket] of clients) {
      if (bucket.end > time) break;
      clients.delete(key);
    }
    let bucket = clients.get(id);
    if (!bucket) {
      if (clients.size >= maxClients) return reject(503, 1000);
      bucket = { end: time + windowMs, requests: 0, failures: 0, pending: 0 };
      clients.set(id, bucket);
    }
    const remaining = bucket.end - time;
    if (bucket.requests >= maxRequests || bucket.failures >= maxFailures)
      return reject(429, remaining);
    // Reserve before awaiting authentication so parallel failures cannot bypass the cap.
    if (bucket.pending + bucket.failures >= maxFailures)
      return reject(429, Math.min(1000, remaining));
    bucket.requests++;
    bucket.pending++;
    try {
      const response = await next();
      if (response.status === 401 || response.status === 403) bucket.failures++;
      return response;
    } finally {
      bucket.pending--;
    }
  };
}
