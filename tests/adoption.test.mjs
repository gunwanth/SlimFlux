import test from "node:test";
import assert from "node:assert/strict";
import { declares, fetches, dailyRows } from "../scripts/adoption.mjs";

const name = "@slimflux/video-auth";
test("dependents must explicitly declare a package", () => {
  for (const key of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ])
    assert(declares({ [key]: { [name]: "^1" } }, name));
  assert(
    !declares(
      {
        name,
        description: name,
        dependencies: { "@slimflux/video-auth-test": "1" },
      },
      name,
    ),
  );
});
test("only observed public SlimFlux tarball fetches count", () => {
  const base =
    "2026-12-20T11:12:13Z npm http fetch GET 200 https://registry.npmjs.org/@slimflux/video-auth/-/video-auth-1.0.0.tgz 50ms";
  assert.deepEqual(
    fetches(
      [
        base,
        base + " (cache hit)",
        base + " (cache revalidated)",
        base.replace("registry.npmjs.org", "127.0.0.1"),
        base.replace("/-/video-auth-1.0.0.tgz", ""),
        base.replace("2026-12-20", "2026-12-19"),
      ].join("\n"),
    ),
    [{ name, date: "2026-12-20" }],
  );
});
test("30 days produce 90 rows with missing npm data distinct from zero", () => {
  const rows = dailyRows(
    {
      npm: { "2026-12-20": { [name]: 0 } },
      logs: { a: [{ name, date: "2026-12-20" }], b: null },
    },
    "2027-01-18",
  )
    .trim()
    .split("\n");
  assert.equal(rows.length, 91);
  assert.equal(rows[1], "2026-12-20,@slimflux/video-auth,0,1");
  assert.equal(rows[2], "2026-12-20,@slimflux/video-playback,,0");
});
