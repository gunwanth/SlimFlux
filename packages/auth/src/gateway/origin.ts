import type { PlaybackPolicy } from "./policy.js";
import { privatePlayback } from "./routes.js";
export type SignedPolicy = Omit<PlaybackPolicy, "readMedia"> & {
  /** Trusted, origin-scoped cache for immutable HLS fragments only. */
  segments?: (
    object: string,
    load: () => Promise<Response>,
  ) => Promise<Response>;
};
/** Only the server receives short-lived object signatures. */
export function signedPlayback(
  origin: import("../index.js").OriginSigner,
  policy: SignedPolicy,
  transport: typeof fetch = fetch,
) {
  return privatePlayback({
    ...policy,
    async readMedia(object, viewer, signal) {
      const remaining = Math.floor((viewer.expiresAt - Date.now()) / 1000);
      if (remaining < 1) return new Response(null, { status: 403 });
      try {
        const load = async () => {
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
            throw Object.assign(Error("Invalid signed origin"), {
              code: "INVALID_SIGNED_ORIGIN",
              retryable: false,
            });
          const deadline = AbortSignal.any([
            signal,
            AbortSignal.timeout(30000),
          ]);
          const get = (retry = false) =>
            transport(url, {
              redirect: "error",
              cache: "no-store",
              signal: deadline,
              ...(retry && { headers: { "Cache-Control": "no-cache" } }),
            });
          let response = await get();
          // A 304 has no media body. Reuse the signed URL and original deadline once.
          if (
            response.status === 304 &&
            !deadline.aborted &&
            Date.now() < viewer.expiresAt
          )
            response = await get(true);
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
        };
        let result =
          policy.segments &&
          (object.endsWith(".m4s") || object.endsWith("/init.mp4"))
            ? await policy.segments(object, load)
            : await load();
        if (
          result.status === 304 &&
          !signal.aborted &&
          Date.now() < viewer.expiresAt
        )
          result = await load();
        if (Date.now() >= viewer.expiresAt || signal.aborted) {
          await result.body?.cancel();
          return new Response(null, { status: 403 });
        }
        return result;
      } catch {
        return new Response(null, { status: 502 });
      }
    },
  });
}
