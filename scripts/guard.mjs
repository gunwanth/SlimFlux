import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { entries, inspectText, lockfile, manifest } from "./policy.mjs";

// Read Git blobs so unstaged edits cannot hide a staged violation.
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const revision = process.argv[2];
if (revision) assert(/^[a-f0-9]{40}$/.test(revision));
const listing = revision
  ? git("ls-tree", "-rz", revision)
  : git("ls-files", "--stage", "-z");
const files = new Map();
const blobs = [];
for (const row of listing.split("\0").filter(Boolean)) {
  const match = /^(100644) (?:blob )?([a-f0-9]+)(?: 0)?\t([\w./-]+)$/.exec(row);
  assert(match, "Unexpected executable, link, conflict or filename");
  const [, , sha, path] = match;
  assert(
    /^(?:[\w./-]+\.(?:md|ts|mjs|html|json|ya?ml)|LICENSE|packages\/\w+\/LICENSE|Dockerfile|\.gitignore|\.gitattributes|\.dockerignore|\.npmrc|\.github\/CODEOWNERS)$/.test(
      path,
    ),
    path + ": unapproved file type",
  );
  assert(
    !/(?:^|\/)(?:\.env|\.ssh|node_modules|dist|credentials\.json|service-account\.json)(?:$|[./])/.test(
      path,
    ),
    path + ": private or generated file",
  );
  blobs.push({ sha, path });
}
// One bounded Git process for all blobs keeps hooks fast on Windows.
const data = execFileSync("git", ["cat-file", "--batch"], {
  input: blobs.map(({ sha }) => sha + "\n").join(""),
  maxBuffer: 16 * 1024 * 1024,
});
let offset = 0;
for (const { sha, path } of blobs) {
  const end = data.indexOf(10, offset);
  assert(end >= offset, "Missing Git response");
  const [oid, type, length] = data
    .toString("ascii", offset, end)
    .trim()
    .split(" ");
  assert(
    oid === sha && type === "blob" && Number(length) < 1000000,
    path + ": invalid or oversized blob",
  );
  const start = end + 1;
  offset = start + Number(length);
  assert(data[offset] === 10, "Truncated Git blob");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(
    data.subarray(start, offset),
  );
  offset++;
  inspectText(path, text);
  files.set(path, text);
}
assert.equal(files.get(".npmrc")?.trim(), "ignore-scripts=true");
const root = JSON.parse(files.get("package.json"));
assert.equal(root.private, true);
assert.deepEqual(root.workspaces, ["packages/*"]);
assert.deepEqual(root.scripts, {
  doctor: "node scripts/doctor.mjs",
  "check-media": "node scripts/media-check.mjs",
  eval: "node scripts/eval.mjs",
  build: "npm run build --workspaces",
  test: "npm run build && node --test tests/sdk.test.mjs tests/private.test.mjs",
  "check-private": "node --test tests/private.test.mjs",
  demo: "node examples/local.mjs",
  browser: "node tests/browser.mjs",
  "check-abr": "node tests/abr.mjs",
  "check-congestion": "node tests/congestion.mjs",
  packages: "npm run build && node scripts/pack.mjs",
  "check-pack": "node scripts/check-pack.mjs",
  guard: "node scripts/guard.mjs && node --test tests/guard.test.mjs",
});
const tokens = JSON.parse(files.get("tokens.json"));
assert.deepEqual(Object.keys(tokens).sort(), [
  "packages",
  "project",
  "tag",
  "version",
]);
assert.equal(tokens.project, root.name);
assert.equal(tokens.tag, "alpha");
assert.match(tokens.version, /^\d+\.\d+\.\d+-alpha\.\d+$/);
assert.deepEqual(
  Object.keys(tokens.packages).sort(),
  Object.keys(entries).sort(),
);
const workspaces = Object.keys(entries).map(
  (id) => "packages/" + id + "/package.json",
);
for (const path of files.keys())
  if (path.endsWith("/package.json"))
    assert(workspaces.includes(path), "unexpected manifest");
for (const id of Object.keys(entries)) {
  const pkg = JSON.parse(files.get("packages/" + id + "/package.json"));
  manifest(id, pkg);
  assert.equal(pkg.version, tokens.version, id + ": version mismatch");
}
lockfile(JSON.parse(files.get("package-lock.json")));
console.log("Checked " + files.size + " files in " + (revision || "index"));
