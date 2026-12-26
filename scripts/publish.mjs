import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pinnedCli } from "./release-cli.mjs";
import { verifiedArchives } from "./release-artifact.mjs";
import { cli as npmPin } from "./dependency-age.mjs";
import { verifyRegistry } from "./registry.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const repo = "gunwanth/SlimFlux";
const registry = "https://registry.npmjs.org";

export function planRelease({ refType, refName, dryRun = true, index } = {}) {
  const catalog = index ?? verifyRegistry().index;
  if (!dryRun) assert.equal(refType, "tag", "Live releases require a tag");
  if (refType === "tag")
    assert.equal(
      refName,
      "v" + catalog.version,
      "Release tag does not match version",
    );
  if (catalog.version.includes("-"))
    assert.notEqual(catalog.tag, "latest", "Prerelease must not target latest");
  const steps = Object.entries(catalog.packages).map(
    ([name, { file, integrity }]) => ({
      name,
      file,
      integrity,
      args: [
        "publish",
        resolve(file),
        "--tag",
        catalog.tag,
        "--access",
        "public",
        ...(dryRun ? ["--dry-run"] : ["--provenance"]),
      ],
    }),
  );
  return { version: catalog.version, tag: catalog.tag, dryRun, steps };
}

export function authorize(plan, env, git, npmVersion) {
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.GITHUB_REPOSITORY, repo);
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  const ref = "refs/tags/v" + plan.version;
  assert.equal(env.GITHUB_REF, ref);
  assert.equal(
    env.GITHUB_WORKFLOW_REF,
    repo + "/.github/workflows/release.yml@" + ref,
  );
  assert.equal(env.GITHUB_REF_TYPE, "tag");
  assert.equal(env.GITHUB_REF_NAME, "v" + plan.version);
  assert.match(env.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(git("rev-parse", "HEAD"), env.GITHUB_SHA);
  assert.equal(git("rev-parse", ref + "^{commit}"), env.GITHUB_SHA);
  git(
    "merge-base",
    "--is-ancestor",
    env.GITHUB_SHA,
    "refs/remotes/origin/main",
  );
  assert.equal(npmVersion, npmPin.version, "Unexpected release npm version");
  assert(
    env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    "Missing GitHub OIDC",
  );
  assert(!env.NPM_TOKEN && !env.NODE_AUTH_TOKEN, "Static tokens disabled");
}

export async function pending(plan, request = fetch) {
  const missing = [];
  for (const step of plan.steps) {
    const response = await request(
      registry + "/" + step.name.replaceAll("/", "%2f") + "/" + plan.version,
      { redirect: "error", signal: AbortSignal.timeout(15000) },
    );
    if (response.status === 404) {
      missing.push(step);
      continue;
    }
    assert.equal(
      response.status,
      200,
      step.name + " registry HTTP " + response.status,
    );
    const entry = await response.json();
    assert.equal(entry.name, step.name);
    assert.equal(entry.version, plan.version);
    assert.equal(
      entry.dist?.integrity,
      step.integrity,
      step.name + " integrity mismatch",
    );
  }
  return missing;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  for (const arg of args)
    assert(
      arg === "--dry-run" || arg === "--publish",
      "Use --dry-run or --publish",
    );
  assert(
    !(args.includes("--dry-run") && args.includes("--publish")),
    "Cannot pass both --dry-run and --publish",
  );
  const dryRun = !args.includes("--publish");
  const plan = planRelease({
    index: dryRun ? undefined : verifiedArchives(),
    refType: process.env.GITHUB_REF_TYPE,
    refName: process.env.GITHUB_REF_NAME,
    dryRun,
  });
  const cli =
    !dryRun || process.env.GITHUB_ACTIONS === "true"
      ? await pinnedCli()
      : [
          process.env.npm_execpath,
          join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
          join(
            dirname(process.execPath),
            "../lib/node_modules/npm/bin/npm-cli.js",
          ),
        ].find((p) => p && existsSync(p));
  assert(cli, "Could not locate npm-cli.js");
  if (!dryRun) {
    authorize(
      plan,
      process.env,
      (...args) => execFileSync("git", args, { encoding: "utf8" }).trim(),
      execFileSync(process.execPath, [cli, "--version"], {
        encoding: "utf8",
      }).trim(),
    );
  }
  // Check the entire set before the first write. Always exercise all archives in dry runs.
  const remaining = await pending(plan);
  console.log(
    "Missing versions:",
    remaining.map((s) => s.name).join(", ") || "none",
  );
  for (const step of dryRun ? plan.steps : remaining) {
    const hash = createHash("sha512")
      .update(readFileSync(step.file))
      .digest("base64");
    assert.equal(
      "sha512-" + hash,
      step.integrity,
      step.name + " archive changed",
    );
    console.log("npm", step.args.join(" "));
    execFileSync(
      process.execPath,
      [cli, ...step.args, "--ignore-scripts", "--registry=" + registry],
      {
        stdio: "inherit",
        env: { ...process.env, "npm_config_@slimflux:registry": registry },
      },
    );
  }
}
