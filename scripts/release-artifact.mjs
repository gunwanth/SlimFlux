import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { release, verifyRegistry } from "./registry.mjs";

const folder = "release-archives";
export function inspectArchives(dir = folder, env = process.env) {
  const { GITHUB_SHA: sha, GITHUB_RUN_ID: run } = env;
  assert.match(sha ?? "", /^[a-f0-9]{40}$/);
  assert.match(run ?? "", /^\d+$/);
  const { version, tag, packages: limits } = release();
  const packages = {};
  assert(lstatSync(dir).isDirectory());
  const ids = Object.keys(limits).sort();
  assert.deepEqual(
    readdirSync(dir).sort(),
    ids.map((id) => "slimflux-video-" + id + "-" + version + ".tgz"),
  );
  const seal = createHash("sha512").update(
    JSON.stringify([sha, run, version, tag]),
  );
  for (const id of ids) {
    const name = "@slimflux/video-" + id;
    const file = join(dir, "slimflux-video-" + id + "-" + version + ".tgz");
    const stats = lstatSync(file);
    assert(
      stats.isFile() && stats.size > 0 && stats.size <= limits[id],
      name + " invalid archive",
    );
    const integrity =
      "sha512-" +
      createHash("sha512").update(readFileSync(file)).digest("base64");
    seal.update(JSON.stringify([name, integrity]));
    packages[name] = { file, integrity };
  }
  return { index: { version, tag, packages }, digest: seal.digest("hex") };
}

export function verifiedArchives(dir = folder, env = process.env) {
  const { index, digest } = inspectArchives(dir, env);
  assert.equal(digest, env.RELEASE_DIGEST, "Release artifact digest mismatch");
  return index;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { index } = verifyRegistry();
  mkdirSync(folder);
  for (const { file } of Object.values(index.packages))
    copyFileSync(file, join(folder, file));
  const sealed = inspectArchives();
  for (const [name, pkg] of Object.entries(index.packages))
    assert.equal(sealed.index.packages[name].integrity, pkg.integrity);
  appendFileSync(process.env.GITHUB_OUTPUT, "digest=" + sealed.digest + "\n");
}
