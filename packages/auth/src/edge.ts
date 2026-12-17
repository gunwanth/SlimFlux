import { isUuid, type Claims, type sessions } from "./index.js";
import type { RequestGuard } from "./limit.js";
export { rateLimit, type RateOptions, type RequestGuard } from "./limit.js";
// Worker-compatible. Only generated media paths may enter the shared cache.
export function mediaPath(path: string) {
  const id =
    /^\/([\da-f-]{36})\/(?:master\.m3u8|\d+\/(?:index\.m3u8|init\.mp4|seg\d+\.m4s))$/.exec(
      path,
    )?.[1];
  return isUuid(id) ? id : undefined;
}
const denied = () =>
  new Response(null, {
    status: 403,
    headers: { "Cache-Control": "private, no-store" },
  });
function cookie(request: Request) {
  const raw = request.headers.get("cookie") ?? "";
  if (raw.length > 16384) return "";
  const tokens = raw
    .split(";")
    .map((value) => value.trim())
    .filter((value) => value.startsWith("vod="));
  return tokens.length === 1 ? tokens[0].slice(4) : "";
}
export async function authorizeMedia(
  request: Request,
  auth: ReturnType<typeof sessions>,
  serve: (url: URL, viewer: Claims) => Promise<Response>,
  guard?: RequestGuard,
): Promise<Response> {
  if (guard) return guard(request, () => authorizeMedia(request, auth, serve));
  const url = new URL(request.url);
  const asset = mediaPath(url.pathname);
  if (request.method !== "GET" || !asset || !secure(url)) return denied();
  const viewer = await auth.verify(cookie(request), asset, "viewer");
  if (!viewer) return denied();
  url.search = "";
  const response = await serve(url, viewer);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { status: response.status, headers });
}

export interface PlaybackPolicy {
  guard?: RequestGuard;
  auth: ReturnType<typeof sessions>;
  identify: (request: Request) => Promise<string | null>;
  canView: (
    subject: string,
    asset: string,
    sessionId?: string,
  ) => Promise<boolean>;
  readMedia: (object: string, viewer: Claims) => Promise<Response>;
  readKey: (
    asset: string,
    keyId: string,
    viewer: Claims,
  ) => Promise<Uint8Array | undefined>;
  ttlSeconds?: number;
}

// Mount behind a trusted HTTPS origin. The application owns identity and ACLs.
function secure(url: URL) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
  );
}
export function privatePlayback(policy: PlaybackPolicy) {
  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (!secure(url)) return denied();
    const loopback = url.protocol === "http:";
    const session = /^\/session\/([^/]+)$/.exec(url.pathname);
    if (session) {
      const asset = session[1];
      if (request.method !== "POST" || !isUuid(asset)) return denied();
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return denied();
      const subject = await policy.identify(request);
      if (
        typeof subject !== "string" ||
        subject.length > 256 ||
        !subject.trim() ||
        (await policy.canView(subject, asset)) !== true
      )
        return denied();
      const ttl = policy.ttlSeconds ?? 900;
      const { token, claims } = await policy.auth.issue(
        asset,
        subject,
        "viewer",
        ttl,
      );
      return Response.json(
        { manifest: "/" + asset + "/master.m3u8", expiresAt: claims.expiresAt },
        {
          headers: {
            "Cache-Control": "private, no-store",
            "Set-Cookie":
              "vod=" +
              token +
              "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
              ttl +
              (loopback ? "" : "; Secure"),
          },
        },
      );
    }
    if (request.method !== "GET") return denied();
    const allowed = async (viewer: Claims) =>
      (await policy.canView(viewer.subject, viewer.asset, viewer.session)) ===
      true;
    const key = /^\/keys\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (key) {
      return policy.auth.keyResponse(
        cookie(request),
        key[1],
        key[2],
        async (a, k, viewer) =>
          (await allowed(viewer)) ? policy.readKey(a, k, viewer) : undefined,
      );
    }
    return authorizeMedia(request, policy.auth, async (path, viewer) =>
      (await allowed(viewer))
        ? policy.readMedia(path.pathname.slice(1), viewer)
        : denied(),
    );
  };
  const guard = policy.guard;
  return guard
    ? (request: Request) => guard(request, () => handle(request))
    : handle;
}

/** Only the server receives short-lived object signatures. */
export function signedPlayback(
  origin: import("./index.js").OriginSigner,
  policy: Omit<PlaybackPolicy, "readMedia">,
  transport: typeof fetch = fetch,
) {
  return privatePlayback({
    ...policy,
    async readMedia(object, viewer) {
      const remaining = Math.floor((viewer.expiresAt - Date.now()) / 1000);
      if (remaining < 1) return new Response(null, { status: 403 });
      try {
        const url = await origin.sign(object, Math.min(60, remaining));
        if (Date.now() >= viewer.expiresAt)
          return new Response(null, { status: 403 });
        const parsed = new URL(url);
        if (
          parsed.protocol !== "https:" ||
          parsed.username ||
          parsed.password ||
          parsed.hash
        )
          throw Error("Invalid signed origin");
        const response = await transport(url, {
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(30000),
        });
        if (response.status !== 200 || Date.now() >= viewer.expiresAt) {
          await response.body?.cancel();
          return new Response(null, {
            status:
              Date.now() >= viewer.expiresAt
                ? 403
                : response.status === 404
                  ? 404
                  : 502,
          });
        }
        const type = object.endsWith(".m3u8")
          ? "application/vnd.apple.mpegurl"
          : object.endsWith(".m4s")
            ? "video/iso.segment"
            : "video/mp4";
        return new Response(response.body, {
          headers: { "Content-Type": type },
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    },
  });
}
