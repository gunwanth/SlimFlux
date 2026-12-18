import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  inspectText,
  manifest,
  packageFiles,
  lockfile,
} from "../scripts/policy.mjs";

test("rejects credentials and unsafe execution without running input", () => {
  for (const sample of [
    "ghp_" + "x".repeat(36),
    "ev" + "al('example')",
    "shell" + ": true",
    "\u202e",
  ])
    assert.throws(() => inspectText("demo.ts", sample));
  assert.throws(() =>
    inspectText("packages/playback/src/index.ts", "node:child_process"),
  );
});
test("denies lifecycle hooks and undeclared package payloads", () => {
  const pkg = JSON.parse(readFileSync("packages/playback/package.json"));
  manifest("playback", pkg);
  assert.throws(() =>
    manifest("playback", { ...pkg, dependencies: { unexpected: "1.0.0" } }),
  );
  assert.throws(() =>
    manifest("playback", { ...pkg, main: "./dist/other.cjs" }),
  );
  assert.throws(() =>
    manifest("playback", { ...pkg, peerDependenciesMeta: {} }),
  );
  const changed = structuredClone(pkg);
  changed.exports["."].require.default = "./dist/index.js";
  assert.throws(() => manifest("playback", changed));
  pkg.scripts.postinstall = "echo example";
  assert.throws(() => manifest("playback", pkg));
  const files = [
    "README.md",
    "LICENSE",
    "package.json",
    ...["js", "cjs", "d.ts", "d.cts"].map((ext) => "dist/index." + ext),
  ];
  packageFiles("playback", files);
  assert.throws(() => packageFiles("playback", [...files, "dist/extra.js"]));
});
test("rejects nonregistry tarballs and missing integrity", () => {
  const lock = JSON.parse(readFileSync("package-lock.json"));
  lockfile(lock);
  const dep = lock.packages["node_modules/bullmq"];
  const original = dep.resolved;
  dep.resolved = "https://example.org/sample.tgz";
  assert.throws(() => lockfile(lock));
  dep.resolved = original;
  delete dep.integrity;
  assert.throws(() => lockfile(lock));
});

test("auth exports require the isolated Redis entry and reject extra subpaths", () => {
  const pkg = JSON.parse(readFileSync("packages/auth/package.json", "utf8"));
  manifest("auth", pkg);
  const extra = structuredClone(pkg);
  extra.exports["./unapproved"] = pkg.exports["./redis"];
  assert.throws(() => manifest("auth", extra));
  delete pkg.exports["./redis"];
  assert.throws(() => manifest("auth", pkg));
});
