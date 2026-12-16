import { isUuid, type Claims, type sessions } from "./index.js";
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
  return (
    request.headers.get("cookie")?.match(/(?:^|;\s*)vod=([^;]+)/)?.[1] ?? ""
  );
}
export async function authorizeMedia(
  request: Request,
  auth: ReturnType<typeof sessions>,
  serve: (url: URL, viewer: Claims) => Promise<Response>,
) {
  const url = new URL(request.url);
  const asset = mediaPath(url.pathname);
  if (request.method !== "GET" || !asset) return denied();
  const viewer = await auth.verify(cookie(request), asset, "viewer");
  if (!viewer) return denied();
  url.search = "";
  const response = await serve(url, viewer);
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "private, no-store");
  return new Response(response.body, { status: response.status, headers });
}

export interface PlaybackPolicy {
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
export function privatePlayback(policy: PlaybackPolicy) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const loopback =
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!loopback && url.protocol !== "https:") return denied();
    const session = /^\/session\/([^/]+)$/.exec(url.pathname);
    if (session) {
      const asset = session[1];
      if (request.method !== "POST" || !isUuid(asset)) return denied();
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return denied();
      const subject = await policy.identify(request);
      if (!subject || !(await policy.canView(subject, asset))) return denied();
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
    const allowed = (viewer: Claims) =>
      policy.canView(viewer.subject, viewer.asset, viewer.session);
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
}
