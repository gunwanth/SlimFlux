import type { RequestGuard, RateOptions } from "./edge.js";
// Single-key operations work in Redis Cluster. A generation prevents late completions
// from changing the counters of a new window.
const take = `
local ttl=redis.call('pttl',KEYS[1])
if ttl<0 then
 redis.call('hset',KEYS[1],'id',ARGV[1],'requests',0,'pending',0,'failed',0)
 redis.call('pexpire',KEYS[1],ARGV[2])
 ttl=tonumber(ARGV[2])
end
local v=redis.call('hmget',KEYS[1],'id','requests','pending','failed')
if tonumber(v[2])>=tonumber(ARGV[3]) or tonumber(v[3])+tonumber(v[4])>=tonumber(ARGV[4]) then return math.max(1,ttl) end
redis.call('hincrby',KEYS[1],'requests',1)
redis.call('hincrby',KEYS[1],'pending',1)
return v[1]`;
const finish = `
if redis.call('hget',KEYS[1],'id')==ARGV[1] then
 redis.call('hincrby',KEYS[1],'pending',-1)
 redis.call('hincrby',KEYS[1],'failed',ARGV[2])
end
return 1`;
export function redisRateLimit({
  clientKey,
  windowMs = 60000,
  maxFailures = 10,
  maxRequests = 300,
  command,
}: Pick<
  RateOptions,
  "clientKey" | "windowMs" | "maxFailures" | "maxRequests"
> & { command: (...args: string[]) => Promise<unknown> }): RequestGuard {
  if (
    typeof command !== "function" ||
    typeof clientKey !== "function" ||
    ![windowMs, maxFailures, maxRequests].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    windowMs > 86400000
  )
    throw Object.assign(Error("Invalid rate limits"), {
      code: "INVALID_RATE_LIMIT",
      retryable: false,
    });
  const hashes = new Map<string, Promise<string>>();
  async function execute(script: string, ...args: string[]) {
    let hash = hashes.get(script);
    if (!hash) {
      hash = crypto.subtle
        .digest("SHA-1", new TextEncoder().encode(script))
        .then((bytes) =>
          Array.from(new Uint8Array(bytes), (b) =>
            b.toString(16).padStart(2, "0"),
          ).join(""),
        );
      hashes.set(script, hash);
    }
    try {
      return await command("EVALSHA", await hash, "1", ...args);
    } catch (e) {
      if (!(e instanceof Error && /^NOSCRIPT\b/.test(e.message))) throw e;
      return command("EVAL", script, "1", ...args);
    }
  }
  return async (request, next) => {
    const id = clientKey(request);
    const deny = (status: number, ms = 1000) =>
      new Response(null, {
        status,
        headers: {
          "Cache-Control": "private, no-store",
          "Retry-After": String(Math.ceil(ms / 1000)),
        },
      });
    if (typeof id !== "string" || !id.trim() || id.length > 256)
      return deny(403);
    const key = "slimflux:limit:" + id;
    let token;
    try {
      token = await execute(
        take,
        key,
        crypto.randomUUID(),
        String(windowMs),
        String(maxRequests),
        String(maxFailures),
      );
    } catch {
      return deny(503);
    }
    if (typeof token === "number") return deny(429, token);
    if (typeof token !== "string") return deny(503);
    let failed = "1";
    try {
      const res = await next();
      if (res.status !== 401 && res.status !== 403) failed = "0";
      return res;
    } finally {
      try {
        await execute(finish, key, token, failed);
      } catch {
        /* Reservation stays until window expiry. */
      }
    }
  };
}
