// Local-only Blob integration. No default credential chain or external endpoints.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  randomBytes,
  randomUUID,
  createHash,
  createDecipheriv,
} from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import tls from "node:tls";
import {
  BlobServiceClient,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import { azure } from "@slimflux/video-server/azure";
import { processUpload, mediaTools } from "@slimflux/video-server";
import { sessions } from "@slimflux/video-auth";
import { azureOrigin, azurePlayback } from "@slimflux/video-auth/azure";

const host = "127.0.0.1",
  account = "localtest",
  bucket = "privatevod";
const bin = resolve(
  "results/azurite-tools/node_modules/azurite/dist/src/blob/main.js",
);
await stat(bin);
const dir = await mkdtemp(resolve("results/blob-test-"));
const { ffmpeg, ffprobe } = mediaTools();
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let child,
  phase = "TLS";
try {
  const win = process.platform === "win32";
  const openssl =
    process.env.OPENSSL_PATH ??
    (win ? "C:/Program Files/Git/usr/bin/openssl.exe" : "openssl");
  const cert = join(dir, "test.pem"),
    priv = join(dir, "test.key");
  execFileSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      priv,
      "-out",
      cert,
      ...(win ? ["-config", "C:/Program Files/Git/usr/ssl/openssl.cnf"] : []),
    ],
    { stdio: "ignore" },
  );
  tls.setDefaultCACertificates([await readFile(cert, "utf8")]);
  const socket = createServer().listen(0, host);
  await once(socket, "listening");
  const { port } = socket.address();
  await new Promise((ok) => socket.close(ok));
  const secret = randomBytes(64).toString("base64");
  const endpoint = "https://" + host + ":" + port + "/" + account;
  phase = "launch";
  child = spawn(
    process.execPath,
    [
      bin,
      "--blobHost",
      host,
      "--blobPort",
      String(port),
      "--location",
      dir,
      "--cert",
      cert,
      "--key",
      priv,
      "--oauth",
      "basic",
      "--silent",
      "--disableTelemetry",
    ],
    {
      cwd: dir,
      windowsHide: true,
      env: { ...process.env, AZURITE_ACCOUNTS: account + ":" + secret },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (d) => {
      log = (log + d).slice(-2000);
    });
  for (let i = 0; !log.includes("successfully listens"); i++) {
    if (child.exitCode !== null || i > 200)
      throw Error("Emulator startup failed " + log.slice(-220));
    await wait(100);
  }
  const client = new BlobServiceClient(
    endpoint,
    new StorageSharedKeyCredential(account, secret),
    { retryOptions: { maxTries: 1 } },
  );
  const container = client.getContainerClient(bucket);
  phase = "create container";
  await container.create();
  const store = azure(container);
  const input = join(dir, "sample.mp4");
  execFileSync(ffmpeg, [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "6",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-crf",
    "12",
    "-c:a",
    "aac",
    input,
  ]);
  phase = "source generation";
  const length = (await stat(input)).size;
  assert(length > 2097152);
  phase = "block upload";
  await store.put("fixture.mp4", input, "video/mp4");
  const source = container.getBlockBlobClient("fixture.mp4");
  assert.equal(
    sha(await source.downloadToBuffer()),
    sha(await readFile(input)),
  );
  const blocks = (await source.getBlockList("committed")).committedBlocks
    .length;
  assert(blocks >= 2);
  phase = "stream upload";
  const expected = new Map();
  let key;
  const video = await processUpload({
    body: createReadStream(input),
    contentLength: length,
    stagingRoot: dir,
    uploadConcurrency: 4,
    batchSize: 2,
    storage: {
      async put(name, file, type, signal) {
        expected.set(name, sha(await readFile(file)));
        await store.put(name, file, type, signal);
      },
    },
    encryption: {
      uri: (a, k) => "/keys/" + a + "/" + k,
      save: async (a, k, b) => {
        key = Buffer.from(b);
      },
    },
  });
  assert.equal(expected.size, video.compression.objects);
  const listed = [];
  for await (const item of container.listBlobsFlat({
    prefix: video.assetId + "/",
  }))
    listed.push(item.name);
  assert.deepEqual(listed.sort(), [...expected.keys()].sort());
  phase = "overwrite";
  await assert.rejects(store.put(video.manifest, cert, "text/plain"), (e) =>
    [409, 412].includes(e.statusCode),
  );
  // Azurite basic OAuth accepts a synthetic identity. No cloud token is requested.
  const now = Math.floor(Date.now() / 1000),
    tid = randomUUID();
  const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const token = [
    encode({ alg: "none", typ: "JWT" }),
    encode({
      oid: randomUUID(),
      tid,
      iss: "https://sts.windows.net/" + tid + "/",
      aud: "https://storage.azure.com",
      iat: now,
      nbf: now - 60,
      exp: now + 900,
    }),
    "",
  ].join(".");
  const service = new BlobServiceClient(
    endpoint,
    {
      getToken: async () => ({ token, expiresOnTimestamp: (now + 900) * 1000 }),
    },
    { retryOptions: { maxTries: 1 } },
  );
  phase = "delegation";
  const signer = azureOrigin(service, bucket);
  const signed = await signer.sign(video.manifest, 3);
  const status = async (url) => {
    const r = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    await r.body?.cancel();
    return r.status;
  };
  phase = "SAS";
  const bare = await status(signed.split("?")[0]),
    authorized = await status(signed);
  assert([401, 403, 404].includes(bare));
  assert.equal(authorized, 200);
  const altered = new URL(signed);
  altered.searchParams.set("sig", "invalid");
  const tampered = await status(altered);
  assert.equal(tampered, 403);
  const crossObject = new URL(signed);
  crossObject.pathname = crossObject.pathname.replace(
    "master.m3u8",
    "240/init.mp4",
  );
  assert.equal(await status(crossObject), 403);
  const auth = sessions(randomBytes(32));
  let revoked = false;
  const handle = azurePlayback(service, bucket, {
    auth,
    identify: async () => "tester",
    canView: async (s, a) => !revoked && s === "tester" && a === video.assetId,
    readKey: async (a, k) => (k === video.keyId ? key : undefined),
  });
  const base = "https://watch.invalid/";
  const session = await handle(
    new Request(base + "session/" + video.assetId, { method: "POST" }),
  );
  const cookie = session.headers.get("set-cookie").split(";")[0];
  const get = (path, cred = cookie) =>
    handle(new Request(base + path, { headers: { cookie: cred } }));
  const read = async (path) => {
    assert.equal((await get(path, "")).status, 403);
    const response = await get(path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("location"), false);
    return Buffer.from(await response.arrayBuffer());
  };
  phase = "gateway";
  const data = new Map();
  for (const [path, hash] of expected) {
    const body = await read(path);
    assert.equal(sha(body), hash);
    data.set(path, body);
  }
  const keyPath = "keys/" + video.assetId + "/" + video.keyId;
  const playbackKey = await read(keyPath);
  const tracks = [];
  phase = "decode";
  for (const { height } of video.levels) {
    const prefix = video.assetId + "/" + height + "/";
    const playlist = data.get(prefix + "index.m3u8").toString();
    const parts = [data.get(prefix + "init.mp4")];
    for (const [, iv, name] of playlist.matchAll(
      /IV=0x([\da-f]+)\r?\n#EXTINF:[^\n]+\n(seg\d+\.m4s)/g,
    )) {
      const cipher = createDecipheriv(
        "aes-128-cbc",
        playbackKey,
        Buffer.from(iv, "hex"),
      );
      parts.push(cipher.update(data.get(prefix + name)), cipher.final());
    }
    const file = join(dir, height + ".mp4");
    await writeFile(file, Buffer.concat(parts));
    const { streams } = JSON.parse(
      execFileSync(
        ffprobe,
        ["-v", "error", "-count_frames", "-show_streams", "-of", "json", file],
        { encoding: "utf8" },
      ),
    );
    assert.equal(
      streams.find((s) => s.codec_type === "video").nb_read_frames,
      "180",
    );
    assert(
      streams.some(
        (s) => s.codec_name === "aac" && Number(s.nb_read_frames) > 0,
      ),
    );
    tracks.push({ height, frames: 180, audio: "aac" });
  }
  revoked = true;
  for (const path of [keyPath, video.manifest])
    assert.equal((await get(path)).status, 403);
  await wait(4200);
  const expired = await status(signed);
  assert.equal(expired, 403);
  const report = {
    provider: "Azurite",
    identity: "synthetic",
    blocks,
    assetId: video.assetId,
    ...video.compression,
    tracks,
    verifiedObjects: data.size,
    bare,
    authorized,
    tampered,
    expired,
    sasBoundToObject: true,
    overwriteBlocked: true,
    revocation: true,
  };
  await writeFile("results/azurite.json", JSON.stringify(report, null, 2));
  console.log(report);
} catch (e) {
  console.error(
    phase,
    e.code,
    e.statusCode,
    e.cause?.code,
    e instanceof assert.AssertionError
      ? e.message.slice(0, 200)
      : e.message.split("\n")[0].split("?")[0].slice(0, 180),
  );
  process.exitCode = 1;
} finally {
  if (child && child.exitCode === null) {
    const exit = once(child, "exit");
    child.kill();
    await exit;
  }
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
