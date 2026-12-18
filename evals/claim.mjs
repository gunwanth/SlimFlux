import { createVideoWorker } from "@slimflux/video-server/queue";
// Deliberately block after the lock has been taken. Only the parent test can start this fixture.
if (!process.send) throw Error("Launch from redis-recovery.mjs");
const worker = createVideoWorker(
  {
    name: process.env.SLIMFLUX_EVAL_QUEUE,
    connection: {
      host: "127.0.0.1",
      port: Number(process.env.SLIMFLUX_EVAL_REDIS_PORT),
      password: process.env.SLIMFLUX_EVAL_REDIS_PASSWORD,
    },
  },
  async ({ assetId }, progress) => {
    await progress(25);
    process.send({ assetId });
    return new Promise(() => {});
  },
);
worker.on("error", () => process.exit(1));
process.on("disconnect", () => process.exit(1));
