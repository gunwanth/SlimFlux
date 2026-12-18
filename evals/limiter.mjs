import { redisRateLimit } from "@slimflux/video-auth/redis";
import assert from "node:assert/strict";
export async function checkLimiter(first, second, name) {
  const replicas = await Promise.all(
    [first, second].map(async (q) => {
      const redis = q;
      return redisRateLimit({
        clientKey: () => name,
        command: (cmd, ...args) => redis.call(cmd, ...args),
      });
    }),
  );
  let admitted = 0;
  const request = new Request("http://localhost/");
  const responses = await Promise.all(
    Array.from({ length: 1000 }, (_, i) =>
      replicas[i % 2](request, async () => {
        admitted++;
        return new Response(null, { status: 403 });
      }),
    ),
  );
  assert.equal(admitted, 10);
  assert.equal(responses.filter((r) => r.status === 429).length, 990);
  return { admitted, rateLimited: 990 };
}
