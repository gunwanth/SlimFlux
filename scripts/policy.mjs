import assert from "node:assert/strict";

export const entries = {
  auth: ["index", "local", "azure", "aws", "edge"],
  playback: ["index"],
  server: ["index", "queue", "azure", "s3"],
};

export function inspectText(path, text) {
  assert(
    !/[\u202a-\u202e\u2066-\u2069\x00]/u.test(text),
    path + ": binary or bidi controls",
  );
  assert(
    !/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|npm_)[\w-]{30,}|AKIA[A-Z0-9]{16}|AccountKey=[a-zA-Z0-9+/]{40,}/.test(
      text,
    ),
    path + ": possible credential",
  );
  if (!/\.(?:[cm]?[jt]s|html|yml|yaml)$|Dockerfile$/.test(path)) return;
  assert(
    !/\beval\s*\(|\bnew\s+Function\s*\(|\bshell\s*:\s*true|\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/i.test(
      text,
    ),
    path + ": unsafe execution pattern",
  );
  if (/^packages\//.test(path) && /\bchild_process\b/.test(text))
    assert(
      /^packages\/server\/(src\/index\.ts|dist\/index\.c?js)$/.test(path),
      path + ": unexpected process access",
    );
}

export function manifest(id, pkg) {
  // Temporary compatibility while the optional Redis entry lands.
  const paths = id === "auth" && Object.hasOwn(pkg.exports, "./redis")
    ? [...entries[id], "redis"]
    : entries[id];
  assert.equal(pkg.name, "@slimflux/video-" + id);
  assert.equal(pkg.type, "module");
  assert.equal(pkg.main, "./dist/index.cjs");
  assert.equal(pkg.module, "./dist/index.js");
  assert.equal(pkg.types, "./dist/index.d.ts");
  const peers = {
    auth: [
      "@aws-sdk/client-s3",
      "@aws-sdk/cloudfront-signer",
      "@aws-sdk/s3-request-presigner",
      "@azure/storage-blob",
    ],
    server: ["@aws-sdk/client-s3", "@azure/storage-blob", "bullmq"],
    playback: ["hls.js"],
  }[id];
  assert.deepEqual(Object.keys(pkg.peerDependencies).sort(), peers);
  assert.deepEqual(
    pkg.peerDependenciesMeta,
    Object.fromEntries(peers.map((name) => [name, { optional: true }])),
  );
  assert.deepEqual(
    Object.keys(pkg.dependencies ?? {}).sort(),
    id === "server" ? ["@seankit/ffmpeg", "@seankit/ffprobe"] : [],
  );
  for (const range of Object.values(pkg.dependencies ?? {}))
    assert(/^\d+\.\d+\.\d+$/.test(range), "Pin runtime dependencies exactly");
  for (const name of paths) {
    const file = "./dist/" + name;
    assert.deepEqual(pkg.exports[name === "index" ? "." : "./" + name], {
      import: { types: file + ".d.ts", default: file + ".js" },
      require: { types: file + ".d.cts", default: file + ".cjs" },
    });
  }
  assert.deepEqual(pkg.scripts, {
    build: "tsup --config ../../tsup.config.ts",
  });
  assert.deepEqual(pkg.files, ["dist"]);
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  for (const field of [
    "bin",
    "directories",
    "bundledDependencies",
    "bundleDependencies",
    "optionalDependencies",
    "devDependencies",
    "config",
    "browser",
    "imports",
    "typesVersions",
  ])
    assert(!(field in pkg), id + ": unexpected " + field);
  assert.deepEqual(
    new Set(Object.keys(pkg.exports)),
    new Set(paths.map((e) => (e === "index" ? "." : "./" + e))),
  );
  for (const range of Object.values({
    ...pkg.dependencies,
    ...pkg.peerDependencies,
  }))
    assert(
      /^\^?\d+\.\d+\.\d+$/.test(range),
      id + ": unexpected dependency source",
    );
}

export function lockfile(lock) {
  assert.equal(lock.lockfileVersion, 3);
  for (const [name, spec] of Object.entries(lock.packages)) {
    if (!name || Object.keys(entries).some((id) => name === "packages/" + id))
      continue;
    if (spec.link) {
      assert(
        Object.keys(entries).some(
          (id) =>
            name === "node_modules/@slimflux/video-" + id &&
            spec.resolved === "packages/" + id,
        ),
        "unexpected workspace link",
      );
      continue;
    }
    assert(
      /^https:\/\/registry\.npmjs\.org\/[\w@./+-]+\.tgz$/.test(spec.resolved) &&
        /^sha512-[A-Za-z0-9+/]{86}==$/.test(spec.integrity),
      name + ": expected npm registry and SHA512",
    );
  }
}

export function packageFiles(id, files) {
  const expected = [
    "README.md",
    "LICENSE",
    "package.json",
    ...entries[id].flatMap((e) =>
      ["js", "cjs", "d.ts", "d.cts"].map((ext) => "dist/" + e + "." + ext),
    ),
  ];
  assert.deepEqual(
    [...files].sort(),
    expected.sort(),
    id + ": unexpected package contents",
  );
}
