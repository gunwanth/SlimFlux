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
import {
  dependents,
  searchPage,
  rollingTraffic,
} from "../scripts/adoption.mjs";
test("deduplicate public manifests across SDKs and ignore private or unrelated packages", async () => {
  const hit = {
    repository: { full_name: "public/example", private: false },
    sha: "a".repeat(40),
  };
  const data = await dependents((path) =>
    path.startsWith("search/")
      ? {
          total_count: 3,
          incomplete_results: false,
          items: [
            hit,
            hit,
            {
              ...hit,
              repository: { full_name: "private/example", private: true },
            },
          ],
        }
      : {
          encoding: "base64",
          size: 150,
          content: Buffer.from(
            JSON.stringify({
              dependencies: { [name]: "1", "@slimflux/video-server": "2" },
            }),
          ).toString("base64"),
        },
  );
  assert.deepEqual(data[name], {
    complete: true,
    repositories: ["public/example"],
  });
  assert.deepEqual(data["@slimflux/video-server"], data[name]);
  assert.deepEqual(data["@slimflux/video-playback"], {
    complete: true,
    repositories: [],
  });
});
test("partial responses retry and can never silently yield a clean zero", async () => {
  let calls = 0;
  const ok = { total_count: 0, incomplete_results: false, items: [] };
  assert.equal(
    await searchPage(
      "search?page=1",
      () => (++calls === 1 ? { ...ok, incomplete_results: true } : ok),
      async () => {},
    ),
    ok,
  );
  await assert.rejects(
    searchPage(
      "search?page=1",
      () => ({ ...ok, total_count: 1 }),
      async () => {},
    ),
  );
});
test("rolling unique cloners come from GitHub's aggregate even before campaign data", () => {
  const data = rollingTraffic({
    count: 4,
    uniques: 2,
    clones: [
      { timestamp: "2026-12-18", uniques: 2 },
      { timestamp: "2026-12-19", uniques: 2 },
    ],
  });
  assert.deepEqual(data, {
    first: "2026-12-18",
    last: "2026-12-19",
    clones: 4,
    uniqueCloners: 2,
  });
});
