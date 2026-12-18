import { redisRateLimit } from "@slimflux/video-auth/redis";
import { reserveVolume } from "../deploy/reservations.mjs";
import { checkLimiter } from "./limiter.mjs";
import assert from "node:assert/strict";
export async function virtualRedis(first, second, root) {
  const commands = {};
  const guard = redisRateLimit({
    clientKey: () => "test",
    maxRequests: 2000,
    command: (cmd, ...args) => {
      commands[cmd] = (commands[cmd] ?? 0) + 1;
      return first.call(cmd, ...args);
    },
  });
  const read = async () =>
    assert.equal(
      (
        await guard(
          new Request("https://local.test"),
          async () => new Response(null),
        )
      ).status,
      200,
    );
  for (let i = 0; i < 500; i++) await read();
  assert.equal(commands.EVAL, 2);
  await first.script("flush");
  await read();
  assert.deepEqual(commands, { EVALSHA: 1002, EVAL: 4 });
  const burst = await checkLimiter(first, second, "virtual");
  const budget = {
    volume: "virtual",
    root,
    limit: 8 * 1048576,
    bytes: 1048576,
  };
  const jobs = await Promise.allSettled(
    Array.from({ length: 100 }, (_, i) =>
      reserveVolume(i % 2 ? first : second, budget),
    ),
  );
  const accepted = jobs.filter((j) => j.status === "fulfilled");
  assert.equal(accepted.length, 8);
  for (const j of jobs)
    if (j.status === "rejected")
      assert.match(j.reason.message, /Insufficient shared/);
  await assert.rejects(
    reserveVolume(first, { ...budget, limit: budget.limit * 2 }),
    /mismatch/,
  );
  await accepted[0].value();
  const next = await reserveVolume(second, budget);
  await accepted[0].value();
  await assert.rejects(reserveVolume(first, budget), /Insufficient/);
  await Promise.all(accepted.slice(1).map((j) => j.value()));
  await next();
  assert.equal(await first.exists("slimflux:volume:virtual"), 0);
  const leaseBudget = {
    volume: "virtual-lease",
    root,
    limit: 1048576,
    bytes: 1048576,
    leaseMs: 1200,
  };
  const held = await reserveVolume(first, leaseBudget);
  await new Promise((r) => setTimeout(r, 1600));
  await assert.rejects(
    reserveVolume(second, leaseBudget),
    /Insufficient shared/,
  );
  await held();
  assert.equal(await first.exists("slimflux:volume:virtual-lease"), 0);
  await reserveVolume(first, {
    ...leaseBudget,
    leaseMs: 1000,
    autoRenew: false,
  });
  await assert.rejects(
    reserveVolume(second, leaseBudget),
    /Insufficient shared/,
  );
  await new Promise((r) => setTimeout(r, 1200));
  const reclaimed = await reserveVolume(second, leaseBudget);
  await reclaimed();
  assert.equal(await first.exists("slimflux:volume:virtual-lease"), 0);
  return {
    commands,
    burst,
    reservations: {
      accepted: 8,
      rejected: 92,
      afterRelease: 1,
      remaining: 0,
      heartbeatKeptAlive: true,
      expiredLeaseReclaimed: true,
    },
  };
}
