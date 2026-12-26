import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  inspectText,
  manifest,
  packageFiles,
  lockfile,
} from "../scripts/policy.mjs";
import { authorize, pending, planRelease } from "../scripts/publish.mjs";

test("rejects credentials and unsafe execution without running input", () => {
  for (const sample of [
    "ghp_" + "x".repeat(36),
    "ASIA" + "A".repeat(16),
    "rediss://:" + "x".repeat(12) + "@redis.example:6379",
    "https://acct.blob.core.windows.net/c/b?sig=" + "A".repeat(44),
    "ev" + "al('example')",
    "shell" + ": true",
    "\u202e",
  ])
    assert.throws(() => inspectText("demo.ts", sample));
  inspectText("tests/sample.ts", "https://origin.invalid/a?sig=fixture");
  assert.throws(() =>
    inspectText("packages/playback/src/index.ts", "node:child_process"),
  );
  assert.throws(
    () => inspectText("packages/playback/src/index.ts", 'import "node:fs"'),
    /Node built-in in browser package/,
  );
  assert.throws(
    () => inspectText("packages/playback/dist/index.cjs", 'require("crypto")'),
    /Node built-in in browser package/,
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
  const base = JSON.parse(readFileSync("packages/playback/package.json"));
  assert.throws(() => manifest("playback", { ...base, version: "alpha" }));
  assert.throws(() => manifest("playback", { ...base, license: "GPL-3.0" }));
  assert.throws(() =>
    manifest("playback", {
      ...base,
      repository: { ...base.repository, directory: "packages/other" },
    }),
  );
  assert.throws(() => manifest("playback", { ...base, description: "   " }));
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

test("planRelease enforces matching release tags and alpha dist-tag", () => {
  const index = {
    version: "0.1.0-alpha.0",
    tag: "alpha",
    packages: {
      "@slimflux/video-auth": {
        file: "slimflux-video-auth-0.1.0-alpha.0.tgz",
        integrity: "sha512-test",
      },
      "@slimflux/video-playback": {
        file: "slimflux-video-playback-0.1.0-alpha.0.tgz",
        integrity: "sha512-test",
      },
      "@slimflux/video-server": {
        file: "slimflux-video-server-0.1.0-alpha.0.tgz",
        integrity: "sha512-test",
      },
    },
  };
  const dry = planRelease({
    refType: "tag",
    refName: "v0.1.0-alpha.0",
    dryRun: true,
    index,
  });
  assert.equal(dry.steps.length, 3);
  assert.deepEqual(dry.steps[0].args, [
    "publish",
    resolve("slimflux-video-auth-0.1.0-alpha.0.tgz"),
    "--tag",
    "alpha",
    "--access",
    "public",
    "--dry-run",
  ]);
  const live = planRelease({
    refType: "tag",
    refName: "v0.1.0-alpha.0",
    dryRun: false,
    index,
  });
  assert.ok(live.steps.every((s) => s.args.includes("--provenance")));
  const sealedIndex = {
    ...index,
    packages: Object.fromEntries(
      Object.entries(index.packages).map(([name, archive]) => [
        name,
        { ...archive, file: "release-archives/" + archive.file },
      ]),
    ),
  };
  const sealed = planRelease({
    refType: "tag",
    refName: "v0.1.0-alpha.0",
    dryRun: false,
    index: sealedIndex,
  });
  for (const step of sealed.steps)
    assert.equal(step.args[1], resolve(step.file));
  for (const refType of [undefined, "branch"])
    assert.throws(
      () => planRelease({ index, dryRun: false, refType }),
      /require a tag/,
    );
  assert.throws(
    () =>
      planRelease({
        refType: "tag",
        refName: "v9.9.9",
        dryRun: true,
        index,
      }),
    /Release tag does not match version/,
  );
  assert.throws(
    () =>
      planRelease({
        index: { ...index, tag: "latest" },
      }),
    /Prerelease must not target latest/,
  );
});

test("version tag pushes validate without credentials or publication", () => {
  const workflow = readFileSync(
    ".github/workflows/release.yml",
    "utf8",
  ).replaceAll("\r\n", "\n");
  const [validation, publication] = workflow.split("\n  publish:\n");
  assert.match(validation, /on:\n  push:\n    tags:\n      - "v\*\.\*\.\*"/);
  assert.match(validation, /dry_run:[\s\S]*default: true/);
  assert.match(validation, /node scripts\/publish\.mjs --dry-run/);
  assert.doesNotMatch(validation, /id-token: write|--publish\b/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
  assert.equal(
    publication.trim().split("\n")[0],
    "if: github.event_name == 'workflow_dispatch' && github.event.inputs.dry_run == 'false' && github.ref_type == 'tag'",
  );
  assert.match(publication, /environment: npm-release/);
  assert.match(publication, /needs: \[guard, verify, build\]/);
});

test("live releases require the exact workflow, tag, main ancestry and OIDC", () => {
  const version = "0.1.0-alpha.0";
  const ref = "refs/tags/v" + version;
  const sha = "a".repeat(40);
  const env = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "gunwanth/SlimFlux",
    GITHUB_REF: ref,
    GITHUB_SHA: sha,
    GITHUB_REF_TYPE: "tag",
    GITHUB_REF_NAME: "v" + version,
    GITHUB_WORKFLOW_REF:
      "gunwanth/SlimFlux/.github/workflows/release.yml@" + ref,
    ACTIONS_ID_TOKEN_REQUEST_URL: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
  };
  const calls = [];
  const git = (...args) => {
    calls.push(args);
    return sha;
  };
  const check = (patch = {}, run = git, npm = "11.21.3") =>
    authorize({ version }, { ...env, ...patch }, run, npm);
  check();
  assert.deepEqual(calls, [
    ["rev-parse", "HEAD"],
    ["rev-parse", ref + "^{commit}"],
    ["merge-base", "--is-ancestor", sha, "refs/remotes/origin/main"],
  ]);
  for (const patch of [
    { GITHUB_REF: "refs/heads/main" },
    { GITHUB_REPOSITORY: "fork/repo" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_WORKFLOW_REF: "other" },
    { GITHUB_SHA: "b".repeat(40) },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" },
    { NODE_AUTH_TOKEN: "fixture" },
    { NPM_TOKEN: "fixture" },
  ])
    assert.throws(() => check(patch));
  assert.throws(() => check({}, git, "10.9.8"));
  assert.throws(
    () =>
      check({}, (cmd) => {
        if (cmd === "merge-base") throw Error("not on main");
        return sha;
      }),
    /not on main/,
  );
});

test("release retries skip only identical versions and fail closed on registry errors", async () => {
  const version = "0.1.0-alpha.0";
  const steps = ["auth", "playback", "server"].map((id) => ({
    name: "@slimflux/video-" + id,
    integrity: "sha512-" + id,
  }));
  const plan = { version, steps };
  const check = (count, patch = {}) =>
    pending(plan, async (url) => {
      const i = steps.findIndex(
        (s) =>
          url ===
          "https://registry.npmjs.org/" +
            s.name.replaceAll("/", "%2f") +
            "/" +
            version,
      );
      assert(i >= 0);
      return i >= count
        ? { status: 404 }
        : {
            status: 200,
            json: async () => ({
              name: steps[i].name,
              version,
              dist: { integrity: steps[i].integrity },
              ...(i === count - 1 ? patch : {}),
            }),
          };
    });
  for (let count = 0; count <= 3; count++)
    assert.deepEqual(await check(count), steps.slice(count));
  await assert.rejects(
    check(3, { dist: { integrity: "changed" } }),
    /integrity mismatch/,
  );
  await assert.rejects(check(1, { name: "other" }));
  await assert.rejects(check(2, { version: "other" }));
  for (const status of [401, 403, 429, 500])
    await assert.rejects(
      pending(plan, async () => ({ status })),
      /registry HTTP/,
    );
  await assert.rejects(
    pending(plan, async () => {
      throw Error("offline");
    }),
    /offline/,
  );
});

import {
  checkVersion,
  verifyAge,
  hold,
  cli,
} from "../scripts/dependency-age.mjs";
import {
  inspectArchives,
  verifiedArchives,
} from "../scripts/release-artifact.mjs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { release } from "../scripts/registry.mjs";

test("72-hour hold checks exact time, registry identity, checksum and source", () => {
  const now = Date.UTC(2026, 0, 10);
  const spec = {
    version: "1.0.0",
    integrity: cli.integrity,
    resolved: "https://registry.npmjs.org/demo/-/demo-1.0.0.tgz",
  };
  const dist = { integrity: spec.integrity, tarball: spec.resolved };
  const check = (time, overrides = {}) =>
    checkVersion(
      "demo",
      spec,
      {
        name: "demo",
        versions: {
          "1.0.0": { name: "demo", version: spec.version, dist, ...overrides },
        },
        time: { "1.0.0": time },
      },
      now,
    );
  const valid = new Date(now - hold).toISOString();
  assert.equal(hold, 259200000);
  assert.equal(check(valid), now - hold);
  for (const t of [
    new Date(now - hold + 1).toISOString(),
    new Date(now + 1).toISOString(),
    undefined,
    "invalid",
  ])
    assert.throws(() => check(t));
  for (const override of [
    { name: "other" },
    { dist: { ...dist, integrity: "bad" } },
    { dist: { ...dist, tarball: "bad" } },
  ])
    assert.throws(() => check(valid, override));
});

test("hold fails closed for offline nested optional packages and release CLI", async () => {
  const lock = {
    lockfileVersion: 3,
    packages: {
      "node_modules/outer/node_modules/@scope/native": {
        version: "1.0.0",
        optional: true,
        resolved: "https://registry.npmjs.org/@scope/native/-/native-1.0.0.tgz",
        integrity: cli.integrity,
      },
    },
  };
  await assert.rejects(
    verifyAge(lock, async () => {
      throw Error("offline");
    }),
    /@scope\/native metadata unavailable.*\nnpm metadata unavailable/,
  );
});

test("only the three sealed archives from this commit and run are accepted", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "slimflux-seal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "123" };
  const { version, packages } = release();
  const files = Object.keys(packages).map((id) =>
    join(dir, "slimflux-video-" + id + "-" + version + ".tgz"),
  );
  for (const f of files) writeFileSync(f, "fixture");
  env.RELEASE_DIGEST = inspectArchives(dir, env).digest;
  assert.equal(Object.keys(verifiedArchives(dir, env).packages).length, 3);
  for (const change of [
    { GITHUB_SHA: "b".repeat(40) },
    { GITHUB_RUN_ID: "456" },
    { RELEASE_DIGEST: undefined },
  ])
    assert.throws(
      () => verifiedArchives(dir, { ...env, ...change }),
      /digest mismatch/,
    );
  writeFileSync(files[0], "changed");
  assert.throws(() => verifiedArchives(dir, env), /digest mismatch/);
  rmSync(files[0]);
  assert.throws(() => inspectArchives(dir, env));
  writeFileSync(files[0], "fixture");
  writeFileSync(join(dir, "extra.tgz"), "extra");
  assert.throws(() => inspectArchives(dir, env));
});

test("workflows restrict action references and OIDC", () => {
  for (const source of [
    "- uses: actions/checkout@main",
    "on: pull_request_target",
    "id-token: write",
  ])
    assert.throws(() => inspectText(".github/workflows/test.yml", source));
  const yaml = readFileSync(".github/workflows/release.yml", "utf8").replaceAll(
    "\r\n",
    "\n",
  );
  const [before, publish] = yaml.split("\n  publish:\n");
  assert.match(
    before,
    /node scripts\/dependency-age.mjs[\s\S]*npm ci[\s\S]*build:\n[\s\S]*scripts\/release-artifact.mjs[\s\S]*actions\/upload-artifact@/,
  );
  assert.match(
    publish,
    /artifact-ids: \$\{\{ needs.build.outputs.artifact-id \}\}/,
  );
  assert.match(
    publish,
    /RELEASE_DIGEST: \$\{\{ needs.build.outputs.digest \}\}/,
  );
  assert.doesNotMatch(publish, /npm (ci|install|run)|verify-sdk|npx\b/);
  assert.equal(yaml.match(/id-token: write/g)?.length, 1);
});
