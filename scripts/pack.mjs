import { release, writeRegistry } from "./registry.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import assert from "node:assert/strict";
import { entries, inspectText, manifest, packageFiles } from "./policy.mjs";

const tokens = release();
const dir = mkdtempSync(".pack-check-");
try {
  const reports = JSON.parse(
    execFileSync(
      process.execPath,
      [
        process.env.npm_execpath,
        "pack",
        "--workspaces",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        dir,
      ],
      { encoding: "utf8" },
    ),
  );
  const receipt = {};
  for (const id of Object.keys(entries)) {
    const base = "packages/" + id + "/";
    const pkg = JSON.parse(readFileSync(base + "package.json", "utf8"));
    manifest(id, pkg);
    const report = reports.find((r) => r.name === pkg.name);
    const budget = tokens.packages[id];
    assert(
      report.size <= budget,
      id + ": compressed package exceeds " + budget + " bytes",
    );
    assert.equal(
      report.filename,
      "slimflux-video-" + id + "-" + pkg.version + ".tgz",
    );
    packageFiles(
      id,
      report.files.map((f) => f.path),
    );
    for (const { path } of report.files)
      inspectText(base + path, readFileSync(base + path, "utf8"));
    receipt[report.filename] = report.integrity;
  }
  for (const file of Object.keys(receipt)) renameSync(dir + "/" + file, file);
  writeFileSync(".pack-integrity.json", JSON.stringify(receipt));
  writeRegistry();
  console.log("Verified package file lists and wrote local SHA512 checksums");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
