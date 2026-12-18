import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assetId, isUuid, sessions } from "@slimflux/video-auth";
import {
  mediaPath,
  privatePlayback,
  rateLimit,
  authorizeMedia,
  signedPlayback,
} from "@slimflux/video-auth/edge";
import { localPlayback } from "@slimflux/video-auth/local";
import { azurePlayback } from "@slimflux/video-auth/azure";
import { BlobServiceClient } from "@azure/storage-blob";
import { s3Origin } from "@slimflux/video-auth/aws";
import { S3Client } from "@aws-sdk/client-s3";

test("S3 and R2 proxy only signed, authorized UUID objects without returning the signature", async () => {
  const { asset, policy, revoke } = fixture();
  const cookie =
    "vod=" + (await policy.auth.issue(asset, "alice", "viewer", 60)).token;
  const path = "/" + asset + "/240/seg0.m4s";
  for (const endpoint of [
    "https://s3.us-east-1.amazonaws.com",
    "https://" + "a".repeat(32) + ".r2.cloudflarestorage.com",
  ]) {
    const client = new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    });
    const requests = [];
    const handle = signedPlayback(
      s3Origin(client, "private"),
      { ...policy, readKey: assert.fail },
      async (url, options) => {
        requests.push(new URL(url));
        assert.equal(options.redirect, "error");
        return new Response("media", { headers: { location: url } });
      },
    );
    try {
      assert.equal((await handle(req(path))).status, 403);
      assert.equal(
        (await handle(req("/" + assetId() + "/master.m3u8", cookie))).status,
        403,
      );
      assert.equal(requests.length, 0);
      const result = await handle(req(path + "?sig=untrusted", cookie));
      assert.equal(result.status, 200);
      assert.equal(result.headers.has("location"), false);
      assert.equal(await result.text(), "media");
      assert.equal(requests[0].pathname, "/private" + path);
      assert.ok(requests[0].searchParams.get("X-Amz-Signature"));
      assert.equal(requests[0].searchParams.has("sig"), false);
      assert.ok(Number(requests[0].searchParams.get("X-Amz-Expires")) <= 60);
    } finally {
      client.destroy();
    }
  }
  revoke();
  const blocked = signedPlayback(
    { sign: assert.fail },
    { ...policy, readKey: assert.fail },
    assert.fail,
  );
  assert.equal((await blocked(req(path, cookie))).status, 403);
});

test("1000 parallel unauthorized sessions reserve only ten lookups, including rotated assets", async () => {
  let now = 1000,
    calls = 0,
    key = "client-a";
  const guard = rateLimit({ clientKey: () => key, now: () => now });
  const { asset, policy } = fixture();
  const handle = privatePlayback({
    ...policy,
    guard,
    identify: async () => {
      calls++;
      return null;
    },
  });
  const responses = await Promise.all(
    Array.from({ length: 1000 }, () => handle(login(assetId()))),
  );
  assert.equal(calls, 10);
  assert.equal(responses.filter((r) => r.status === 403).length, 10);
  assert.equal(responses.filter((r) => r.status === 429).length, 990);
  const blocked = await handle(req("/keys/" + asset + "/" + assetId()));
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get("retry-after"), "60");
  assert.match(blocked.headers.get("cache-control"), /no-store/);
  assert.equal(blocked.headers.has("set-cookie"), false);
  key = "client-b";
  assert.equal((await handle(login(asset))).status, 403);
  key = "client-a";
  now += 60000;
  assert.equal((await handle(login(asset))).status, 403);
  assert.equal(calls, 12);
});
test("bounded client tracking, missing identity, successful request quotas and expiry", async () => {
  let now = 0,
    key = null;
  const guard = rateLimit({
    clientKey: () => key,
    now: () => now,
    maxRequests: 2,
    maxFailures: 1,
    maxClients: 1,
    windowMs: 1500,
  });
  const ok = () => guard(req("/"), async () => new Response(null));
  assert.equal((await ok()).status, 403);
  key = "a";
  await assert.rejects(
    guard(req("/"), async () => {
      throw Error("unavailable");
    }),
  );
  assert.equal((await ok()).status, 200);
  assert.equal((await ok()).status, 429);
  key = "b";
  assert.equal((await ok()).status, 503);
  now = 1500;
  assert.equal((await ok()).status, 200);
  for (const maxFailures of [0, -1, NaN, Infinity, 1.5])
    assert.throws(() => rateLimit({ clientKey: () => key, maxFailures }));
});
test("media, cookie ambiguity and revoked access fail before origin reads", async () => {
  const { asset, policy, revoke } = fixture();
  const guard = rateLimit({ clientKey: () => "trusted", maxFailures: 2 });
  const cookie =
    "vod=" + (await policy.auth.issue(asset, "alice", "viewer")).token;
  const path = "/" + asset + "/master.m3u8";
  const handle = privatePlayback({
    ...policy,
    guard,
    readKey: assert.fail,
    readMedia: assert.fail,
  });
  assert.equal((await handle(req(path, cookie + "; " + cookie))).status, 403);
  revoke();
  assert.equal((await handle(req(path, cookie))).status, 403);
  assert.equal(
    (await authorizeMedia(req(path, cookie), policy.auth, assert.fail, guard))
      .status,
    429,
  );
});
const req = (path, cookie = "") =>
  new Request("https://watch.example" + path, { headers: { cookie } });
const login = (asset, identity = "valid") =>
  new Request("https://watch.example/session/" + asset, {
    method: "POST",
    headers: { authorization: identity },
  });
function fixture() {
  let now = Date.now(),
    revoked = false;
  const asset = assetId(),
    keyId = assetId(),
    key = randomBytes(16);
  const auth = sessions(randomBytes(32), () => now);
  const policy = {
    auth,
    ttlSeconds: 30,
    identify: async (request) =>
      request.headers.get("authorization") === "valid" ? "alice" : null,
    canView: async (subject, id, session) =>
      !revoked &&
      subject === "alice" &&
      id === asset &&
      (!session || isUuid(session)),
  };
  return {
    asset,
    keyId,
    key,
    policy,
    revoke: () => {
      revoked = true;
    },
    expire: () => {
      now += 30001;
    },
  };
}
test("UUID syntax, variant and version checks apply before issuance, media and key lookup", async () => {
  const {
    asset,
    policy: { auth },
  } = fixture();
  const { claims, token } = await auth.issue(asset, "user", "viewer");
  assert.ok(isUuid(claims.session) && claims.session !== asset);
  for (const bad of [
    "",
    null,
    "-".repeat(36),
    "00000000-0000-0000-0000-000000000000",
    asset.slice(0, 14) + "f" + asset.slice(15),
    asset.slice(0, 19) + "0" + asset.slice(20),
  ]) {
    assert.equal(isUuid(bad), false);
    assert.equal(mediaPath("/" + bad + "/master.m3u8"), undefined);
    await assert.rejects(auth.issue(bad, "user", "viewer"));
    assert.equal(
      (await auth.keyResponse(token, asset, bad, async () => assert.fail()))
        .status,
      403,
    );
  }
});
test("worker output requires viewer entitlement and the exact asset/key pair", async () => {
  const root = await mkdtemp(join(tmpdir(), "private-vod-"));
  const { asset, keyId, key, policy, revoke } = fixture();
  try {
    const dir = join(root, asset);
    await mkdir(join(dir, "media"), { recursive: true });
    await writeFile(join(dir, "media", "master.m3u8"), "#EXTM3U\n");
    await writeFile(
      join(dir, "result.json"),
      JSON.stringify({ manifest: asset + "/master.m3u8", keyId }),
    );
    await writeFile(join(dir, keyId + ".key"), key);
    const handle = localPlayback(root, policy);
    assert.equal((await handle(login(asset, "invalid"))).status, 403);
    assert.equal((await handle(login(assetId()))).status, 403);
    const session = await handle(login(asset));
    assert.equal(session.status, 200);
    const header = session.headers.get("set-cookie");
    assert.match(header, /HttpOnly.*SameSite=Strict.*Secure/);
    const cookie = header.split(";")[0];
    const master = "/" + asset + "/master.m3u8",
      keyPath = "/keys/" + asset + "/" + keyId;
    for (const bad of [
      "",
      cookie + "X",
      "vod=" + (await policy.auth.issue(asset, "alice", "upload")).token,
    ]) {
      for (const path of [master, keyPath])
        assert.equal((await handle(req(path, bad))).status, 403);
    }
    for (const path of [
      "/" + assetId() + "/master.m3u8",
      "/" + asset + "/result.json",
      "/" + asset + "/" + keyId + ".key",
      "/keys/" + asset + "/" + assetId(),
      "/keys/" + assetId() + "/" + keyId,
    ]) {
      assert.equal((await handle(req(path, cookie))).status, 403);
    }
    assert.equal(await (await handle(req(master, cookie))).text(), "#EXTM3U\n");
    const response = await handle(req(keyPath, cookie));
    assert.match(response.headers.get("cache-control"), /no-store/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), key);
    revoke();
    for (const path of [master, keyPath])
      assert.equal((await handle(req(path, cookie))).status, 403);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test("Azure SDK signs exact private HLS blobs after authorization and keeps SAS server-side", async () => {
  const { asset, keyId, key, policy, expire } = fixture();
  const service = new BlobServiceClient(
    "https://slimfluxtest.blob.core.windows.net",
  );
  let grants = 0;
  service.getUserDelegationKey = async (signedStartsOn, signedExpiresOn) => {
    grants++;
    return {
      signedObjectId: assetId(),
      signedTenantId: assetId(),
      signedStartsOn,
      signedExpiresOn,
      signedService: "b",
      signedVersion: "2023-11-03",
      value: randomBytes(32).toString("base64"),
    };
  };
  const origins = [];
  const handle = azurePlayback(
    service,
    "private",
    {
      ...policy,
      readKey: async (a, k) => (a === asset && k === keyId ? key : undefined),
    },
    async (url, options) => {
      origins.push({ url: new URL(url), options });
      return new Response("fixture", { headers: { location: url } });
    },
  );
  const session = await handle(login(asset)),
    { expiresAt } = await session.json();
  const cookie = session.headers.get("set-cookie").split(";")[0];
  const path = "/" + asset + "/master.m3u8";
  assert.equal((await handle(req(path))).status, 403);
  assert.equal(
    (await handle(req("/" + assetId() + "/master.m3u8", cookie))).status,
    403,
  );
  assert.equal(
    (await handle(req("/keys/" + asset + "/" + keyId, cookie))).status,
    200,
  );
  assert.equal(grants, 0);
  for (const suffix of [
    "master.m3u8",
    "240/index.m3u8",
    "240/init.mp4",
    "240/seg0.m4s",
  ]) {
    const object = "/" + asset + "/" + suffix;
    const response = await handle(req(object + "?sig=untrusted", cookie));
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("location"), false);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const { url, options } = origins.at(-1),
      q = url.searchParams;
    assert.equal(url.pathname, "/private" + object);
    assert.equal(options.redirect, "error");
    assert.equal(q.get("sr"), "b");
    assert.equal(q.get("sp"), "r");
    assert.equal(q.get("spr"), "https");
    assert.ok(q.get("skoid") && q.get("sig") && q.get("sig") !== "untrusted");
    assert.ok(
      Date.parse(q.get("se")) <= expiresAt &&
        Date.parse(q.get("se")) > Date.now(),
    );
  }
  expire();
  assert.equal((await handle(req(path, cookie))).status, 403);
  assert.equal(
    (await handle(req("/keys/" + asset + "/" + keyId, cookie))).status,
    403,
  );
  assert.equal(grants, 1);
  assert.equal(origins.length, 4);
});

test("parallel assets retain independent cookies and forward cancellation", async () => {
  const { policy, asset } = fixture(),
    second = assetId();
  let signal;
  const handle = signedPlayback(
    { sign: async () => "https://storage.example/private" },
    { ...policy, canView: async () => true },
    async (_, opts) => {
      signal = opts.signal;
      return new Response("ok");
    },
  );
  const tokens = await Promise.all(
    [asset, second].map(
      async (id) =>
        (await handle(login(id))).headers.get("set-cookie").split(";")[0],
    ),
  );
  const cookies = tokens.join("; ");
  for (const id of [asset, second]) {
    const ctrl = new AbortController();
    const r = await handle(
      new Request(req("/" + id + "/master.m3u8", cookies), {
        signal: ctrl.signal,
      }),
    );
    assert.equal(r.status, 200);
    assert.equal(signal.aborted, false);
    ctrl.abort();
    assert.equal(signal.aborted, true);
  }
  assert.equal(
    (
      await handle(
        req("/" + asset + "/master.m3u8", cookies + "; " + tokens[0]),
      )
    ).status,
    403,
  );
});
