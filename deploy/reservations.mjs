import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";

// Claims survive a crashed worker. Reconcile the volume before releasing an orphan.
const lua = `
local key=KEYS[1]
local owner=ARGV[1]
local old=redis.call("hget",key,owner)
if ARGV[2]=="release" then
 if not old then return 0 end
 redis.call("hincrby",key,"used",-tonumber(old))
 redis.call("hdel",key,owner)
 if redis.call("hlen",key)==2 then redis.call("del",key) end
 return 1
end
local cap=redis.call("hget",key,"cap")
if cap and cap~=ARGV[3] then return -1 end
if old then return old==ARGV[2] and 1 or -1 end
local used=tonumber(redis.call("hget",key,"used") or 0)
if tonumber(ARGV[2])>math.min(tonumber(ARGV[3]),tonumber(ARGV[4]))-used then return 0 end
redis.call("hset",key,"cap",ARGV[3],owner,ARGV[2])
redis.call("hincrby",key,"used",ARGV[2])
return 1`;
const registered = new WeakSet();
export async function reserveVolume(client, { volume, root, limit, bytes }) {
  if (
    typeof volume !== "string" ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(volume) ||
    ![limit, bytes].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw Error("Invalid volume budget");
  const { bsize, bavail } = await statfs(root, { bigint: true });
  const free = bsize * bavail;
  const key = "slimflux:volume:" + volume,
    owner = randomUUID();
  const cmd = "slimfluxVolumeV1";
  if (!registered.has(client)) {
    client.defineCommand(cmd, { numberOfKeys: 1, lua });
    registered.add(client);
  }
  const run = (...args) =>
    client.runCommand
      ? client.runCommand(cmd, [key, owner, ...args])
      : client[cmd](key, owner, ...args);
  const ok = await run(String(bytes), String(limit), String(free));
  if (ok !== 1)
    throw Error(
      ok === 0 ? "Insufficient shared capacity" : "Volume budget mismatch",
    );
  return () => run("release");
}
