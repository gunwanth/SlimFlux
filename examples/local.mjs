import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  doctor,
  local,
  processVideo,
  contentType,
} from "@slimflux/video-server";
import { sessions } from "@slimflux/video-auth";
import { privatePlayback, rateLimit } from "@slimflux/video-auth/edge";
export async function demo(input, ttl = 900, media, gateway = privatePlayback) {
  const tools = await doctor();
  console.log(tools);
  const dir = await mkdtemp(join(tmpdir(), "vod demo "));
  const auth = sessions(randomBytes(32));
  let secret;
  const clean = () => rm(dir, { recursive: true, force: true });
  try {
    if (!input) {
      input = join(dir, "sample video.mp4");
      execFileSync(
        tools.paths.ffmpeg,
        [
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=640x360:rate=30",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=400",
          "-t",
          "13",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-c:a",
          "aac",
          input,
        ],
        { windowsHide: true },
      );
    }
    const result = await processVideo({
      input,
      storage: media?.storage ?? local(dir),
      encryption: {
        uri: (a, k) => "/keys/" + a + "/" + k,
        async save(a, k, key) {
          secret = key;
        },
      },
    });
    const { assetId, keyId } = result;
    const access = randomBytes(32).toString("base64url");
    const authorization = "Bearer " + access;
    const playback = gateway({
      // Only the loopback listener can reach this demo.
      guard: rateLimit({ clientKey: () => "loopback", maxFailures: 32 }),
      auth,
      ttlSeconds: ttl,
      async identify(request) {
        const value = Buffer.from(request.headers.get("authorization") ?? "");
        const expected = Buffer.from(authorization);
        return value.length === expected.length &&
          timingSafeEqual(value, expected)
          ? "local-viewer"
          : null;
      },
      async canView(subject, id) {
        return subject === "local-viewer" && id === assetId;
      },
      async readKey(id, k) {
        return id === assetId && k === keyId ? secret : undefined;
      },
      async readMedia(object) {
        if (media) return media.readMedia(object);
        return new Response(await readFile(join(dir, object)), {
          headers: { "Content-Type": contentType(object) },
        });
      },
    });
    const files = {
      "/": new URL("./index.html", import.meta.url),
      "/player.js": new URL(import.meta.resolve("@slimflux/video-playback")),
      "/hls.js": join(
        dirname(fileURLToPath(import.meta.resolve("hls.js"))),
        "hls.mjs",
      ),
    };
    const server = createServer(async (req, res) => {
      res.setHeader("Cache-Control", "private, no-store");
      try {
        if (
          req.headers.host !==
          server.address().address + ":" + server.address().port
        )
          return res.writeHead(403).end();
        const path = req.url;
        if (req.method !== (path === "/session" ? "POST" : "GET"))
          return res
            .writeHead(405, { Allow: path === "/session" ? "POST" : "GET" })
            .end();
        if (Object.hasOwn(files, path)) {
          res.setHeader(
            "Content-Type",
            path === "/" ? "text/html" : "text/javascript",
          );
          return res.end(await readFile(files[path]));
        }
        if (path.startsWith("/session/")) return res.writeHead(403).end();
        const route = path === "/session" ? "/session/" + assetId : path;
        const headers = new Headers({
          cookie: req.headers.cookie ?? "",
          authorization: req.headers.authorization ?? "",
        });
        if (req.headers.origin) headers.set("origin", req.headers.origin);
        const response = await playback(
          new Request("http://" + req.headers.host + route, {
            method: req.method,
            headers,
          }),
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      } catch {
        res.writeHead(404).end();
      }
    });
    await new Promise((ok, fail) =>
      server.once("error", fail).listen(0, "127.0.0.1", ok),
    );
    const url = "http://127.0.0.1:" + server.address().port;
    const privateUrl = url + "/#" + access;
    return {
      url,
      privateUrl,
      authorization,
      result,
      async close() {
        server.closeAllConnections();
        server.close();
        await clean();
      },
    };
  } catch (e) {
    await clean();
    throw e;
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const app = await demo(process.argv[2]);
  console.log("Private playback link (keep secret)", app.privateUrl);
  process.once("SIGINT", () => app.close());
}
