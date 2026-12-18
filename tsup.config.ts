import { defineConfig } from "tsup";
import { readFileSync } from "node:fs";

// Each workspace runs tsup with its own directory as cwd.
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
export default defineConfig({
  entry: Object.keys(pkg.exports).map((path) =>
    path === "." ? "src/index.ts" : "src/" + path.slice(2) + ".ts",
  ),
  target: "es2022",
  platform: pkg.name.endsWith("playback") ? "browser" : "node",
  external: [
    ...Object.keys(pkg.peerDependencies),
    ...Object.keys(pkg.dependencies ?? {}),
  ],
  format: ["esm", "cjs"],
  outExtension: ({ format }) => ({ js: format === "esm" ? ".js" : ".cjs" }),
  clean: true,
  shims: !pkg.name.endsWith("playback"),
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: true,
  // The Node adapters share the already published gateway. Keep relative links
  // so consumers resolve the matching format without another package lookup.
  esbuildPlugins:
    pkg.name === "@slimflux/video-auth"
      ? [
          {
            name: "share-edge",
            setup(build) {
              const path =
                build.initialOptions.format === "cjs"
                  ? "./edge.cjs"
                  : "./edge.js";
              build.onResolve({ filter: /^\.\/edge\.js$/ }, () => ({
                path,
                external: true,
              }));
            },
          },
        ]
      : [],
  splitting: false,
  dts: true,
});
