import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

// Keep a trusted snapshot outside the checkout when switching branches.
const dir = execFileSync("git", ["rev-parse", "--git-path", "hooks"], {
  encoding: "utf8",
}).trim();
const marker = "#!/bin/sh\n# SlimFlux guard\nset -eu\n";
const hooks = {
  "pre-commit": 'exec node "$(dirname "$0")/slimflux/guard.mjs"\n',
  "pre-push": `while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_sha" in 0000000000000000000000000000000000000000) continue ;; esac
  commits=$(git rev-list "$local_sha" --not --remotes="$1")
  for commit in $commits; do
    node "$(dirname "$0")/slimflux/guard.mjs" "$commit"
  done
done
`,
};
for (const name of Object.keys(hooks)) {
  const path = join(dir, name);
  assert(
    !existsSync(path) || readFileSync(path, "utf8").startsWith(marker),
    "Existing hook found at " + path + ". Integrate manually.",
  );
}
mkdirSync(join(dir, "slimflux"), { recursive: true });
for (const name of ["guard.mjs", "policy.mjs"])
  writeFileSync(join(dir, "slimflux", name), readFileSync("scripts/" + name));
for (const [name, body] of Object.entries(hooks))
  writeFileSync(join(dir, name), marker + body, { mode: 0o755 });
