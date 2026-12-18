import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { join } from "node:path";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { registry, release, verifyRegistry } from "./registry.mjs";

const { index } = verifyRegistry();
const t = release();
assert.throws(() => release({ ...t, tag: "latest" }));
assert.throws(() =>
  release({ ...t, packages: { ...t.packages, server: 99999 } }),
);
const server = registry().listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port + "/";
const dir = await mkdtemp(join(tmpdir(), "slimflux-registry-"));
try {
  assert.equal((await fetch(url + "package.json")).status, 404);
  assert.equal(
    (await fetch(url + "@slimflux%2fvideo-server", { method: "PUT" })).status,
    403,
  );
  for (const name of Object.keys(index.packages)) {
    const data = await (
      await fetch(url + "@" + encodeURIComponent(name.slice(1)))
    ).json();
    assert.deepEqual(data["dist-tags"], { alpha: index.version });
  }
  const cli = process.env.npm_execpath;
  assert(cli, "Run through npm run check-pack");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !/^(?:http_proxy|https_proxy|all_proxy|npm_config_proxy|npm_config_https_proxy)$/i.test(
          k,
        ),
    ),
  );
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  await promisify(execFile)(
    process.execPath,
    [
      cli,
      "pack",
      ...Object.keys(index.packages).map((n) => n + "@alpha"),
      "--registry=" + url,
      "--ignore-scripts",
      "--fetch-retries=0",
      "--cache=" + join(dir, "cache"),
      "--offline=false",
      "--userconfig=" + join(dir, "empty.npmrc"),
    ],
    { cwd: dir, env, timeout: 90000 },
  );
  for (const { file } of Object.values(index.packages))
    assert.deepEqual(await readFile(join(dir, file)), await readFile(file));
  console.log(
    "Local registry served three byte-identical npm archives under alpha",
  );
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
