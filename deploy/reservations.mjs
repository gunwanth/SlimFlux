import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";

export function redisConnection(env = process.env) {
  const tls = env.REDIS_TLS === "true";
  const rawSentinels = env.REDIS_SENTINELS?.trim();
  if (rawSentinels) {
    const name = env.REDIS_MASTER_NAME?.trim();
    if (!name) throw Error("Missing REDIS_MASTER_NAME");
    const items = rawSentinels.split(",").map((s) => s.trim());
    if (!items.length || items.some((s) => !s))
      throw Error("Invalid REDIS_SENTINELS");
    const sentinels = items.map((entry) => {
      const m = entry.startsWith("[")
        ? /^\[([^\]]+)\]:(\d+)$/.exec(entry)
        : /^([^:\s]+):(\d+)$/.exec(entry);
      const port = m ? Number(m[2]) : NaN;
      if (!m || !m[1].trim() || !Number.isInteger(port) || port < 1 || port > 65535)
        throw Error("Invalid REDIS_SENTINELS");
      return { host: m[1].trim(), port };
    });
    return {
      sentinels,
      name,
      password: env.REDIS_PASSWORD,
      sentinelPassword: env.REDIS_SENTINEL_PASSWORD ?? env.REDIS_PASSWORD,
      ...(tls ? { tls: {}, sentinelTLS: {} } : {}),
    };
  }
  const port = Number(env.REDIS_PORT || 6379);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid REDIS_PORT");
  return {
    host: env.REDIS_HOST || "127.0.0.1",
    port,
    password: env.REDIS_PASSWORD,
    ...(tls ? { tls: {} } : {}),
  };
}

// Lease-backed claims expire automatically if a worker host is killed without releasing.
const lua = `
local key=KEYS[1]
local owner=ARGV[1]
local t=redis.call("time")
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
local raw=redis.call("hgetall",key)
local cap=nil
local live=0
local ownerVal=nil
for i=1,#raw,2 do
 local k,v=raw[i],raw[i+1]
 if k=="cap" then
  cap=v
 elseif k~="used" then
  local sep=string.find(v,":",1,true)
  local b=sep and tonumber(string.sub(v,1,sep-1))
  local exp=sep and tonumber(string.sub(v,sep+1))
  if b and exp and exp>now then
   live=live+b
   if k==owner then ownerVal=b end
  else
   redis.call("hdel",key,k)
  end
 end
end
if ARGV[2]=="release" then
 if not ownerVal then
  if live==0 then redis.call("del",key) else redis.call("hset",key,"used",string.format("%.0f",live)) end
  return 0
 end
 redis.call("hdel",key,owner)
 live=live-ownerVal
 if live<=0 then redis.call("del",key) else redis.call("hset",key,"used",string.format("%.0f",live)) end
 return 1
end
if ARGV[2]=="renew" then
 local lease=tonumber(ARGV[3])
 if not ownerVal then
  if live==0 then redis.call("del",key) else redis.call("hset",key,"used",string.format("%.0f",live)) end
  return 0
 end
 redis.call("hset",key,"used",string.format("%.0f",live),owner,string.format("%.0f:%.0f",ownerVal,now+lease))
 redis.call("pexpire",key,math.max(lease*2,lease+5000))
 return 1
end
if cap and cap~=ARGV[3] and live>0 then
 redis.call("hset",key,"used",string.format("%.0f",live))
 return -1
end
local need=tonumber(ARGV[2])
if ownerVal then
 if ownerVal==need then
  redis.call("hset",key,"used",string.format("%.0f",live))
  return 1
 end
 return -1
end
if need>math.min(tonumber(ARGV[3]),tonumber(ARGV[4]))-live then
 if live==0 then redis.call("del",key) else redis.call("hset",key,"used",string.format("%.0f",live)) end
 return 0
end
local lease=tonumber(ARGV[5])
redis.call("hset",key,"cap",ARGV[3],"used",string.format("%.0f",live+need),owner,string.format("%.0f:%.0f",need,now+lease))
redis.call("pexpire",key,math.max(lease*2,lease+5000))
return 1`;
const registered = new WeakSet();
export async function reserveVolume(
  client,
  { volume, root, limit, bytes, leaseMs = 60000, onLost, autoRenew = true },
) {
  if (
    typeof volume !== "string" ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(volume) ||
    ![limit, bytes].every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw Error("Invalid volume budget");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1000 || leaseMs > 3600000)
    throw Error("Invalid volume lease");
  const { bsize, bavail } = await statfs(root, { bigint: true });
  const free = bsize * bavail;
  const key = "slimflux:volume:" + volume,
    owner = randomUUID();
  const cmd = "slimfluxVolumeV2";
  if (!registered.has(client)) {
    client.defineCommand(cmd, { numberOfKeys: 1, lua });
    registered.add(client);
  }
  const run = (...args) =>
    client.runCommand
      ? client.runCommand(cmd, [key, owner, ...args])
      : client[cmd](key, owner, ...args);
  const ok = await run(
    String(bytes),
    String(limit),
    String(free),
    String(leaseMs),
  );
  if (ok !== 1)
    throw Error(
      ok === 0 ? "Insufficient shared capacity" : "Volume budget mismatch",
    );
  let timer,
    lost = false,
    released = false,
    renewing = false;
  if (autoRenew) {
    const intervalMs = Math.max(500, Math.floor(leaseMs / 3));
    timer = setInterval(async () => {
      if (released || lost || renewing) return;
      renewing = true;
      try {
        const alive = await run("renew", String(leaseMs));
        if (alive === 0 && !released && !lost) {
          lost = true;
          clearInterval(timer);
          onLost?.();
        }
      } catch {
        /* Keep renewing across transient Redis or Sentinel failover reconnects. */
      } finally {
        renewing = false;
      }
    }, intervalMs);
    timer.unref?.();
  }
  return async () => {
    if (released) return 0;
    released = true;
    if (timer) clearInterval(timer);
    return run("release");
  };
}
