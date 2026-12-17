import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { entries } from "./policy.mjs";
const result = [];
for (const [id, items] of Object.entries(entries)) {
  const { name, version } = JSON.parse(
    readFileSync("packages/" + id + "/package.json"),
  );
  for (const item of items) {
    const entry = name + (item === "index" ? "" : "/" + item);
    const bytes = readFileSync("packages/" + id + "/dist/" + item + ".js");
    const times = [];
    for (let i = 0; i < 5; i++) {
      const measure = JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
        const before=process.memoryUsage().heapUsed;
        const start=performance.now();
        await import(process.argv[1]);
        console.log(JSON.stringify([performance.now()-start,process.memoryUsage().heapUsed-before]))
      `,
            entry,
          ],
          { encoding: "utf8" },
        ),
      );
      times.push(measure);
    }
    const median = (i) => times.map((t) => t[i]).sort((a, b) => a - b)[2];
    result.push({
      entry,
      js: bytes.length,
      gzip: gzipSync(bytes).length,
      ms: +median(0).toFixed(2),
      heapKiB: Math.round(median(1) / 1024),
      archive:
        item === "index"
          ? statSync("slimflux-video-" + id + "-" + version + ".tgz").size
          : undefined,
    });
  }
}
console.log(JSON.stringify(result, null, 2));
