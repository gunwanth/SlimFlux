import {
  mkdtemp,
  rm,
  writeFile,
  readFile,
  readdir,
  cp,
} from "node:fs/promises";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename } from "node:path";
const dir = await mkdtemp(join(tmpdir(), "sdk-consumer-"));
const withPeers = await mkdtemp(resolve(".pack-check-"));
try {
  const packs = [];
  const imports = [];
  for (const p of ["auth", "playback", "server"]) {
    const { name, version } = JSON.parse(
      await readFile("packages/" + p + "/package.json", "utf8"),
    );
    packs.push(
      resolve(name.slice(1).replace("/", "-") + "-" + version + ".tgz"),
    );
    imports.push(name);
  }
  const receipt = JSON.parse(await readFile(".pack-integrity.json", "utf8"));
  for (const pack of packs) {
    const hash = createHash("sha512")
      .update(await readFile(pack))
      .digest("base64");
    assert.equal(
      "sha512-" + hash,
      receipt[basename(pack)],
      "Package changed since validation",
    );
  }
  await writeFile(
    join(dir, "package.json"),
    '{"private":true,"type":"module"}',
  );
  execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      "install",
      "--prefer-offline",
      "--include=optional",
      "--no-audit",
      "--ignore-scripts",
      "--no-fund",
      ...packs,
    ],
    { cwd: dir, stdio: "inherit" },
  );
  // Consumer installs resolve independently. Reject drift before loading any code.
  const locked = JSON.parse(
    await readFile("package-lock.json", "utf8"),
  ).packages;
  const consumer = JSON.parse(
    await readFile(join(dir, "package-lock.json"), "utf8"),
  ).packages;
  for (const [path, pkg] of Object.entries(consumer)) {
    if (!path || imports.some((name) => path === "node_modules/" + name))
      continue;
    const name = path.split("node_modules/").at(-1);
    assert(
      Object.entries(locked).some(
        ([key, pin]) =>
          key.split("node_modules/").at(-1) === name &&
          pin.version === pkg.version &&
          pin.resolved === pkg.resolved &&
          pin.integrity &&
          pin.integrity === pkg.integrity,
      ),
      path + " is outside the age-checked lockfile",
    );
  }
  // Inspect the installed manifests, so new subpaths cannot skip the peer-free check.
  const standalone = [];
  const peers = new Set();
  for (const name of imports) {
    const pkg = JSON.parse(
      await readFile(join(dir, "node_modules", name, "package.json"), "utf8"),
    );
    for (const path of Object.keys(pkg.exports))
      standalone.push(name + path.slice(1));
    for (const peer of Object.keys(pkg.peerDependencies)) peers.add(peer);
  }
  await writeFile(
    join(dir, "check.mjs"),
    `
    import assert from "node:assert/strict";
    import { createRequire, syncBuiltinESMExports } from "node:module";
    import { Socket } from "node:net";
    import child from "node:child_process";
    const require = createRequire(import.meta.url);
    for (const peer of ${JSON.stringify([...peers])}) {
      assert.throws(() => require.resolve(peer), { code: "MODULE_NOT_FOUND" }, peer);
    }
    const calls = [];
    function blocked() { calls.push("attempt"); throw Error("Unexpected import side effect"); }
    Socket.prototype.connect = globalThis.fetch = blocked;
    for (const key of ["spawn","spawnSync","exec","execSync","execFile","execFileSync","fork"]) child[key] = blocked;
    syncBuiltinESMExports();
    for (const name of ${JSON.stringify(standalone)}) {
      const esm = await import(name);
      const cjs = require(name);
      assert.deepEqual(Object.keys(esm).sort(), Object.keys(cjs).sort());
      if (name === "@slimflux/video-auth/redis") {
        assert.deepEqual(Object.keys(esm), ["redisRateLimit"]);
        esm.redisRateLimit({clientKey: () => "example", command: blocked});
      } else assert.ok(!("redisRateLimit" in esm));
    }
    await new Promise(done => setImmediate(done));
    assert.deepEqual(calls, []);
  `,
  );
  execFileSync(process.execPath, ["check.mjs"], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, NODE_PATH: "" },
  });
  console.log(
    standalone.length +
      " ESM and CommonJS entry points imported without optional peers or outbound calls",
  );
  // A system installation or a developer's overrides must not mask missing
  // platform dependencies in the actual tarball consumer.
  const isolated = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(path|ffmpeg_path|ffprobe_path|node_path)$/i.test(key),
    ),
  );
  isolated.PATH = dir;
  await writeFile(
    join(dir, "native.mjs"),
    `
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { execFileSync } from "node:child_process";
    import { isAbsolute, relative } from "node:path";
    import { mediaTools, doctor, processVideo, local } from "@slimflux/video-server";
    const paths = mediaTools();
    assert.deepEqual(createRequire(import.meta.url)("@slimflux/video-server").mediaTools(), paths);
    for (const binary of Object.values(paths)) {
      assert.ok(isAbsolute(binary) && relative(process.cwd(), binary).startsWith("node_modules"),
        "Expected an npm-installed executable, got " + binary);
    }
    assert.equal(mediaTools({ffmpeg:"custom"}).ffmpeg,"custom");
    console.log(await doctor());
    execFileSync(paths.ffmpeg, ["-v","error","-f","lavfi","-i","testsrc2=size=640x360:rate=30",
      "-t","1","-c:v","libx264","-pix_fmt","yuv420p","sample.mp4"], {windowsHide:true});
    const result = await processVideo({input:"sample.mp4",storage:local("private")});
    assert.deepEqual(result.levels.map(level=>level.height),[240,360]);
    console.log("Clean consumer encoded HLS without PATH or media overrides");
  `,
  );
  execFileSync(process.execPath, ["native.mjs"], {
    cwd: dir,
    env: isolated,
    stdio: "inherit",
  });
  // Second consumer resolves optional provider peers from the workspace.
  await cp(
    join(dir, "node_modules", "@slimflux"),
    join(withPeers, "node_modules", "@slimflux"),
    { recursive: true },
  );
  const entries = [];
  for (const name of imports) {
    const folder = join(withPeers, "node_modules", name);
    const pkg = JSON.parse(
      await readFile(join(folder, "package.json"), "utf8"),
    );
    assert.equal(pkg.publishConfig.access, "public");
    assert.deepEqual(pkg.files, ["dist"]);
    assert.equal(pkg.license, "MIT");
    const expected = new Set(["package.json", "README.md", "LICENSE", "dist"]);
    for (const [key, conditions] of Object.entries(pkg.exports)) {
      entries.push(name + key.slice(1));
      for (const branch of ["import", "require"]) {
        for (const field of ["types", "default"])
          expected.add(conditions[branch][field].slice(2));
      }
    }
    assert.deepEqual(
      new Set(
        (await readdir(folder, { recursive: true })).map((f) =>
          f.replaceAll("\\", "/"),
        ),
      ),
      expected,
    );
  }
  const check = entries
    .map(
      (name, i) =>
        "import * as m" +
        i +
        " from '" +
        name +
        "';\nassert.deepEqual(Object.keys(m" +
        i +
        ").sort(),Object.keys(require('" +
        name +
        "')).sort());",
    )
    .join("\n");
  await writeFile(
    join(withPeers, "check.mjs"),
    "import { createRequire } from 'node:module';import assert from 'node:assert/strict';const require=createRequire(import.meta.url);\n" +
      check,
  );
  execFileSync(process.execPath, ["check.mjs"], {
    cwd: withPeers,
    stdio: "inherit",
  });
  const ts =
    entries
      .map((name, i) => "import * as m" + i + " from '" + name + "';")
      .join("\n") +
    "\nimport type {Storage} from '@slimflux/video-server';\nimport {local} from '@slimflux/video-server';const store:Storage=local('test');\n" +
    "import {redisRateLimit} from '@slimflux/video-auth/redis';\n" +
    "import type {RequestGuard} from '@slimflux/video-auth/edge';\n" +
    "const guard:RequestGuard=redisRateLimit({clientKey:()=> 'trusted',command:async(...args:string[])=>args.length});\n" +
    "import type {PlaybackAdapter} from '@slimflux/video-playback';\n" +
    "const adapter:PlaybackAdapter=({manifest,validateUrl})=>{validateUrl(manifest);return {destroy(){},levels:()=>[240],quality(level){}}};\n";
  for (const ext of ["mts", "cts"])
    await writeFile(join(withPeers, "check." + ext), ts);
  execFileSync(
    process.execPath,
    [
      resolve("node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2022",
      "--skipLibCheck",
      "check.mts",
      "check.cts",
    ],
    { cwd: withPeers, stdio: "inherit" },
  );
  console.log(
    entries.length +
      " packed entry points passed ESM, CommonJS and TypeScript checks",
  );
} finally {
  await rm(withPeers, { recursive: true, force: true });
  await rm(dir, { force: true, recursive: true });
}

await import("./check-registry.mjs");
