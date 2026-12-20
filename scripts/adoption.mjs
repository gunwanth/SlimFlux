import { execFileSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  appendFileSync,
} from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const repo = "gunwanth/SlimFlux";
const names = ["auth", "playback", "server"].map(
  (id) => "@slimflux/video-" + id,
);
const start = "2026-12-20",
  last = "2027-01-18",
  day = 86400000;
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const root = "results/adoption/";
const warnings = new Set();
const count = (n) => {
  assert(Number.isSafeInteger(n) && n >= 0);
  return n;
};
function gh(...args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 45000,
    maxBuffer: 32000000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
const api = (path) => JSON.parse(gh("api", path));
export function declares(pkg, name) {
  return [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ].some((k) => Object.hasOwn(pkg[k] ?? {}, name));
}
export function fetches(log) {
  const events = [];
  for (const line of log.split("\n")) {
    const m = line.match(
      /http fetch GET 200 https:\/\/registry\.npmjs\.org\/(?:@|%40)slimflux(?:\/|%2f)(video-(?:auth|server|playback))\/-\/[^\s?]+\.tgz\s/i,
    );
    const date = line.match(/(\d{4}-\d\d-\d\d)T[\d:.]+Z/)?.[1];
    if (
      date &&
      date >= start &&
      date <= last &&
      m &&
      !/cache (hit|revalidated)/i.test(line)
    )
      events.push({ date, name: "@slimflux/" + m[1].toLowerCase() });
  }
  return events;
}
function previous() {
  if (process.env.GITHUB_ACTIONS !== "true") return {};
  const runs = api(
    "repos/" +
      repo +
      "/actions/workflows/adoption.yml/runs?branch=main&status=success&per_page=20",
  ).workflow_runs;
  for (const run of runs) {
    if (
      !["schedule", "workflow_dispatch"].includes(run.event) ||
      run.head_repository?.full_name !== repo
    )
      continue;
    try {
      gh(
        "run",
        "download",
        String(count(run.id)),
        "--repo",
        repo,
        "--name",
        "adoption",
        "--dir",
        "results/previous",
      );
      const old = JSON.parse(
        readFileSync("results/previous/history.json", "utf8"),
      );
      assert.equal(old.start, start);
      return old;
    } catch {
      warnings.add("Prior snapshot unavailable. Check historical coverage.");
    }
  }
  return {};
}
function scan(logs) {
  try {
    const runs = JSON.parse(
      gh(
        "run",
        "list",
        "--repo",
        repo,
        "--created",
        "2026-12-19..2027-01-18",
        "--limit",
        "1000",
        "--json",
        "databaseId,attempt,status,updatedAt,workflowName",
      ),
    );
    if (runs.length === 1000) warnings.add("Run listing truncated.");
    for (const run of runs) {
      if (
        run.updatedAt.slice(0, 10) < start ||
        run.workflowName === "SlimFlux adoption" ||
        run.status !== "completed"
      )
        continue;
      for (let attempt = 1; attempt <= run.attempt; attempt++) {
        const key = count(run.databaseId) + "-" + attempt;
        if (logs[key]) continue;
        try {
          const log = gh(
            "run",
            "view",
            String(run.databaseId),
            "--repo",
            repo,
            "--attempt",
            String(attempt),
            "--log",
          );
          assert(log.trim());
          logs[key] = fetches(log);
        } catch {
          logs[key] = null;
          warnings.add("Missing Actions log for " + key);
        }
      }
    }
  } catch {
    warnings.add("Actions run inventory unavailable.");
  }
}
export async function searchPage(
  path,
  request = api,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
) {
  for (let i = 0; i < 3; i++) {
    try {
      const data = request(path);
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      if (
        data.incomplete_results === false &&
        Array.isArray(data.items) &&
        data.items.length ===
          Math.min(100, Math.max(0, count(data.total_count) - (page - 1) * 100))
      )
        return data;
      console.warn("Partial code search response");
    } catch (error) {
      const status = String(error.stderr ?? "").match(/HTTP [0-9]{3}/)?.[0];
      console.warn(
        "Public manifest search failed",
        status ?? "invalid or unavailable response",
      );
    }
    if (i < 2) await wait(i === 0 ? 8000 : 65000);
  }
  throw Error("Manifest search exhausted retries");
}
export function rollingTraffic(traffic) {
  assert(Array.isArray(traffic.clones) && traffic.clones.length);
  return {
    first: iso(traffic.clones[0].timestamp),
    last: iso(traffic.clones.at(-1).timestamp),
    clones: count(traffic.count),
    uniqueCloners: count(traffic.uniques),
  };
}
export async function dependents(request = api) {
  const result = Object.fromEntries(
    names.map((name) => [name, { repositories: [], complete: true }]),
  );
  const cache = new Map();
  let complete = true;
  try {
    for (let page = 1; page <= 10; page++) {
      const path =
        "search/code?q=slimflux+filename%3Apackage.json+is%3Apublic&per_page=100&page=" +
        page;
      let initial =
        page === 1 &&
        request === api &&
        existsSync("results/manifest-search.json");
      const data = await searchPage(path, (p) => {
        if (!initial) return request(p);
        initial = false;
        return JSON.parse(readFileSync("results/manifest-search.json", "utf8"));
      });
      if (data.total_count > 1000) complete = false;
      for (const hit of data.items) {
        const owner = hit.repository.full_name;
        if (
          hit.repository.private ||
          owner.toLowerCase() === repo.toLowerCase()
        )
          continue;
        if (
          !/^[\w.-]+\/[\w.-]+$/.test(owner) ||
          !/^[a-f0-9]{40}$/.test(hit.sha)
        ) {
          complete = false;
          continue;
        }
        try {
          if (!cache.has(hit.sha)) {
            const blob = request("repos/" + owner + "/git/blobs/" + hit.sha);
            assert(blob.encoding === "base64" && blob.size < 1000000);
            cache.set(
              hit.sha,
              JSON.parse(Buffer.from(blob.content, "base64").toString("utf8")),
            );
          }
          for (const name of names) {
            const list = result[name].repositories;
            if (declares(cache.get(hit.sha), name) && !list.includes(owner))
              list.push(owner);
          }
        } catch {
          complete = false;
          console.warn("Public manifest could not be verified");
        }
      }
      if (page * 100 >= data.total_count) break;
    }
  } catch {
    complete = false;
  }
  for (const entry of Object.values(result)) {
    entry.repositories.sort();
    entry.complete = complete;
  }
  if (!complete)
    warnings.add(
      "Public manifest coverage incomplete. Inspect the search logs.",
    );
  return result;
}
export function dailyRows(history, end) {
  const events = Object.values(history.logs).flat().filter(Boolean);
  const rows = ["date_utc,package,npm_downloads,observed_actions_fetches"];
  for (let t = Date.parse(start); iso(t) <= end; t += day) {
    const date = iso(t);
    for (const name of names)
      rows.push(
        [
          date,
          name,
          history.npm[date]?.[name] ?? "",
          events.filter((e) => e.date === date && e.name === name).length,
        ].join(","),
      );
  }
  return rows.join("\n") + "\n";
}
async function track() {
  mkdirSync(root, { recursive: true });
  const now = Date.now(),
    today = iso(now),
    end = iso(Math.min(now - day, Date.parse(last)));
  const h = {
    start,
    last,
    npm: {},
    logs: {},
    snapshots: {},
    clones: {},
    ...previous(),
  };
  const meta = api("repos/" + repo);
  const snapshot = {
    stars: count(meta.stargazers_count),
    forks: count(meta.forks_count),
    dependents: {},
  };
  h.snapshots[today] = snapshot;
  snapshot.dependents = await dependents();
  for (const name of names) {
    if (end >= start)
      try {
        const response = await fetch(
          "https://api.npmjs.org/downloads/range/" +
            start +
            ":" +
            end +
            "/" +
            name.replaceAll("/", "%2F"),
          { signal: AbortSignal.timeout(30000) },
        );
        assert(response.ok);
        const data = await response.json();
        assert.equal(data.package, name);
        for (const { day: date, downloads } of data.downloads) {
          assert(date >= start && date <= end);
          (h.npm[date] ??= {})[name] = count(downloads);
        }
      } catch {
        warnings.add("Missing npm response for " + name);
      }
  }
  scan(h.logs);
  if (existsSync("results/clones.json")) {
    const traffic = JSON.parse(readFileSync("results/clones.json", "utf8"));
    snapshot.traffic = rollingTraffic(traffic);
    for (const item of traffic.clones) {
      const date = iso(item.timestamp);
      if (date >= start && date <= end)
        h.clones[date] = {
          count: count(item.count),
          uniques: count(item.uniques),
        };
    }
  } else
    warnings.add("Clone data unavailable. Check the read-only traffic secret.");
  const lines = [
    "# SlimFlux adoption | " + today + " UTC",
    "",
    "Window " + start + " through " + last + ". Completed npm days only.",
    "",
    snapshot.traffic
      ? "GitHub traffic from " +
        snapshot.traffic.first +
        " through " +
        snapshot.traffic.last +
        " UTC | **" +
        snapshot.traffic.clones +
        " clones** | **" +
        snapshot.traffic.uniqueCloners +
        " unique cloners**"
      : "Rolling traffic unavailable.",
    "",
    "Repository stars **" +
      snapshot.stars +
      "** and forks **" +
      snapshot.forks +
      "**. Campaign clones **" +
      (Object.keys(h.clones).length
        ? Object.values(h.clones).reduce((s, v) => s + v.count, 0)
        : snapshot.traffic
          ? "pending"
          : "unavailable") +
      "** across " +
      Object.keys(h.clones).length +
      " reported days.",
    "",
    "| Package | npm downloads | Days covered | Observed Actions fetches | Public dependent repos today |",
    "|---|---:|---:|---:|---:|",
  ];
  const expected = Math.max(0, (Date.parse(end) - Date.parse(start)) / day + 1);
  for (const name of names) {
    const values = Object.values(h.npm)
      .map((row) => row[name])
      .filter(Number.isInteger);
    const deps = snapshot.dependents[name];
    const hits = Object.values(h.logs)
      .flat()
      .filter((e) => e?.name === name && e.date <= end).length;
    if (values.length < expected)
      warnings.add("Incomplete npm days for " + name);
    lines.push(
      [
        "",
        name,
        values.length ? values.reduce((a, b) => a + b) : "pending",
        values.length + "/" + expected,
        hits,
        deps.complete ? deps.repositories.length : "incomplete",
        "",
      ].join("|"),
    );
  }
  lines.push(
    "",
    "Scanned " +
      Object.values(h.logs).filter(Boolean).length +
      " run attempts. Logged network fetches are a lower bound. Local evals and organic users cannot be identified from hosted logs. Repository totals include automation. Public manifests give partial coverage.",
    "",
    ...[...warnings].map((w) => "- " + w),
    "",
  );
  writeFileSync(root + "history.json", JSON.stringify(h, null, 2));
  writeFileSync(root + "packages.csv", dailyRows(h, end));
  writeFileSync(
    root + "repository.csv",
    [
      "date_utc,stars,forks,clones,daily_unique_cloners",
      ...[...new Set([...Object.keys(h.clones), ...Object.keys(h.snapshots)])]
        .sort()
        .map((d) =>
          [
            d,
            h.snapshots[d]?.stars,
            h.snapshots[d]?.forks,
            h.clones[d]?.count,
            h.clones[d]?.uniques,
          ].join(","),
        ),
    ].join("\n") + "\n",
  );
  writeFileSync(root + "report.md", lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  console.log(lines.join("\n"));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await track();
