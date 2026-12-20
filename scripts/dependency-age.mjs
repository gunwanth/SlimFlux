import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { lockfile } from "./policy.mjs";

export const hold = 72 * 60 * 60 * 1000;
export const cli = {
  version: "11.21.3",
  integrity:
    "sha512-5Cf+jE+XctbhH/zjOOqXC+ity7eec/Tkk4Ql38tf6w+1htp2wYPHmE4c1R1Es3DY227Ac14+SLrlYJwkBicbTg==",
};
export function checkVersion(name, spec, metadata, now) {
  const version = spec.version;
  const id = name + "@" + version;
  const entry = metadata.versions?.[version];
  const time = metadata.time?.[version];
  assert(
    metadata.name === name && entry?.name === name && entry.version === version,
    id + " registry identity mismatch",
  );
  assert(
    entry.dist?.integrity === spec.integrity &&
      (!spec.resolved || entry.dist.tarball === spec.resolved),
    id + " registry integrity or URL mismatch",
  );
  const published = Date.parse(time);
  assert(
    typeof time === "string" &&
      Number.isFinite(published) &&
      new Date(published).toISOString() === time,
    id + " missing or invalid publication time",
  );
  assert(
    now >= published + hold,
    id + " held until " + new Date(published + hold).toISOString(),
  );
  return published;
}

async function metadata(name) {
  const url =
    "https://registry.npmjs.org/" +
    encodeURIComponent(name).replace(/^%40/, "@");
  for (let i = 0; ; i++) {
    try {
      const response = await fetch(url, {
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw Error("registry HTTP " + response.status);
      return await response.json();
    } catch (error) {
      if (i === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** i));
    }
  }
}
export async function verifyAge(lock, get = metadata, now = Date.now()) {
  lockfile(lock);
  const groups = new Map();
  let count = 0;
  for (const [key, spec] of Object.entries(lock.packages)) {
    if (!key || /^packages\/(auth|playback|server)$/.test(key) || spec.link)
      continue;
    const name = key.split("node_modules/").at(-1);
    assert(
      /^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && ![".", ".."].includes(name),
      "Invalid npm name",
    );
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(spec);
    count++;
  }
  assert(count > 0, "Empty dependency inventory");
  groups.set("npm", [...(groups.get("npm") ?? []), cli]);
  const queue = Array.from(groups),
    errors = [];
  let newest = 0;
  async function worker() {
    while (queue.length) {
      const [name, specs] = queue.shift();
      try {
        const data = await get(name);
        for (const spec of specs) {
          try {
            newest = Math.max(newest, checkVersion(name, spec, data, now));
          } catch (e) {
            errors.push(e.message);
          }
        }
      } catch (e) {
        errors.push(name + " metadata unavailable: " + e.message);
      }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  if (errors.length) throw Error(errors.sort().join("\n"));
  return {
    externalEntries: count,
    releaseCLI: cli.version,
    newest: new Date(newest).toISOString(),
    minimumHours: 72,
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(
      await verifyAge(JSON.parse(readFileSync("package-lock.json", "utf8"))),
    );
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
