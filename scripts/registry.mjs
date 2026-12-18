import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { manifest } from "./policy.mjs";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const limits = { auth: 18432, playback: 8192, server: 20480 };
const catalog = "results/release/registry.json";
export function release(t = json("tokens.json")) {
  assert.deepEqual(Object.keys(t).sort(), [
    "packages",
    "project",
    "tag",
    "version",
  ]);
  assert.equal(t.project, "slimflux");
  assert.equal(json("package.json").name, t.project);
  assert.equal(t.tag, "alpha");
  assert.match(t.version, /^\d+\.\d+\.\d+-alpha\.\d+$/);
  assert.deepEqual(Object.keys(t.packages).sort(), Object.keys(limits));
  for (const [id, max] of Object.entries(limits)) {
    const budget = t.packages[id];
    assert(
      Number.isSafeInteger(budget) && budget > 0 && budget <= max,
      id + " invalid budget",
    );
    const pkg = json("packages/" + id + "/package.json");
    manifest(id, pkg);
    assert.equal(pkg.version, t.version);
  }
  return t;
}
function snapshot() {
  const tokens = release(),
    receipt = json(".pack-integrity.json"),
    packages = {},
    files = new Map();
  for (const [id, budget] of Object.entries(tokens.packages)) {
    const pkg = json("packages/" + id + "/package.json");
    const file =
      pkg.name.slice(1).replace("/", "-") + "-" + pkg.version + ".tgz";
    const bytes = readFileSync(file);
    const integrity =
      "sha512-" + createHash("sha512").update(bytes).digest("base64");
    assert.equal(integrity, receipt[file], file + " checksum changed");
    assert(bytes.length <= budget);
    packages[pkg.name] = {
      file,
      integrity,
      bytes: bytes.length,
      headroom: budget - bytes.length,
      manifest: pkg,
    };
    files.set("/" + pkg.name + "/-/" + file, bytes);
  }
  return { index: { ...tokens, packages }, files };
}
export function writeRegistry() {
  const { index } = snapshot();
  mkdirSync("results/release", { recursive: true });
  writeFileSync(catalog, JSON.stringify(index, null, 2) + "\n");
}
export function verifyRegistry() {
  const current = snapshot();
  assert.deepEqual(
    json(catalog),
    current.index,
    "Registry drift. Rebuild with npm run packages",
  );
  return current;
}
export function registry() {
  const { index, files } = verifyRegistry();
  const server = createServer((req, res) => {
    const host = "127.0.0.1:" + server.address().port;
    res.setHeader("Cache-Control", "no-store");
    if (req.headers.host !== host || !["GET", "HEAD"].includes(req.method))
      return res.writeHead(403).end();
    const path = req.url.split("?")[0].replace(/%2f/gi, "/");
    if (files.has(path))
      return res
        .writeHead(200, { "Content-Type": "application/octet-stream" })
        .end(files.get(path));
    const name = path.slice(1);
    if (!path.startsWith("/") || !Object.hasOwn(index.packages, name))
      return res.writeHead(404).end();
    const { manifest: pkg, file, integrity } = index.packages[name];
    const dist = {
      integrity,
      tarball: "http://" + host + "/" + name + "/-/" + file,
    };
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        name,
        "dist-tags": { [index.tag]: index.version },
        versions: { [index.version]: { ...pkg, dist } },
      }),
    );
  });
  return server;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const mode = process.argv[2] ?? "check";
  if (mode === "serve") {
    registry().listen(4873, "127.0.0.1", () =>
      console.log("Serving @slimflux at http://127.0.0.1:4873/"),
    );
  } else {
    assert.equal(mode, "check");
    const { index } = verifyRegistry();
    for (const [name, p] of Object.entries(index.packages))
      console.log(
        name,
        index.version,
        index.tag,
        p.bytes,
        "bytes,",
        p.headroom,
        "spare",
      );
  }
}
