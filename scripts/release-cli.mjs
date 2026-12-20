import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli } from "./dependency-age.mjs";

export async function pinnedCli() {
  const response = await fetch(
    "https://registry.npmjs.org/npm/-/npm-" + cli.version + ".tgz",
    { redirect: "error", signal: AbortSignal.timeout(60000) },
  );
  assert.equal(response.status, 200);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(
    "sha512-" + createHash("sha512").update(bytes).digest("base64"),
    cli.integrity,
    "Unexpected npm CLI checksum",
  );
  const dir = mkdtempSync(join(tmpdir(), "slimflux-npm-"));
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, "npm.tgz");
  writeFileSync(archive, bytes);
  execFileSync("tar", ["-xzf", archive, "-C", dir]);
  return join(dir, "package/bin/npm-cli.js");
}
