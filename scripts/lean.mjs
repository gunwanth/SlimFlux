// Offline release checks. Run after npm run packages.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { entries, manifest, lockfile } from "./policy.mjs";

const load = createRequire(import.meta.url);
const lock = load("../package-lock.json");
lockfile(lock);
const receipt = load("../.pack-integrity.json");
const report = {
  platform: process.platform,
  arch: process.arch,
  packages: [],
  binaries: [],
};
for (const id of Object.keys(entries)) {
  const pkg = load("../packages/" + id + "/package.json");
  manifest(id, pkg);
  const archive =
    pkg.name.slice(1).replace("/", "-") + "-" + pkg.version + ".tgz";
  const bytes = readFileSync(archive);
  assert.equal(
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    receipt[archive],
  );
  const required = Object.keys(pkg.dependencies ?? {});
  for (const dep of required) {
    assert.equal(
      lock.packages["node_modules/" + dep].version,
      pkg.dependencies[dep],
    );
  }
  report.packages.push({
    name: pkg.name,
    version: pkg.version,
    archiveBytes: bytes.length,
    required,
    optionalPeers: Object.keys(pkg.peerDependencies),
    entries: Object.keys(pkg.exports).length,
  });
}
for (const tool of ["ffmpeg", "ffprobe"]) {
  const name = "@seankit/" + tool;
  const binary = load(name);
  const platform = binary.platformKey();
  if (!platform || !binary.path)
    throw Error("Missing platform executable for " + tool);
  const expected = binary.manifest.platforms[platform];
  const entry = lock.packages["node_modules/" + expected.package];
  assert.equal(entry.version, expected.version);
  assert.equal(entry.integrity, expected.integrity);
  const size = statSync(binary.path).size;
  assert.equal(size, expected.binarySize);
  const hash = createHash("sha256");
  for await (const part of createReadStream(binary.path)) hash.update(part);
  const sha256 = hash.digest("hex");
  assert.equal(
    sha256,
    expected.binarySha256,
    tool + " does not match its installed manifest",
  );
  report.binaries.push({
    package: expected.package,
    version: entry.version,
    bytes: size,
    sha256,
  });
}
await mkdir("results", { recursive: true });
await writeFile("results/lean.json", JSON.stringify(report, null, 2));
console.table(
  report.packages.map(({ name, archiveBytes, required, optionalPeers }) => ({
    name,
    archiveBytes,
    required: required.length,
    optionalPeers: optionalPeers.length,
  })),
);
console.log(
  "Installed native tools match the distributor manifests and lockfile integrity records.",
);
