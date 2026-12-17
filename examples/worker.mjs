// Deploy on a dedicated media hostname. VOD_SECRET_HEX is a Worker
// secret shared with the session issuer. MEDIA is a private R2 binding.
import { sessions } from "@slimflux/video-auth";
import { authorizeMedia, rateLimit } from "@slimflux/video-auth/edge";
// Only for requests received directly through Cloudflare's trusted edge.
const guard = rateLimit({
  clientKey: (request) => request.headers.get("CF-Connecting-IP"),
});

export default {
  async fetch(request, env, ctx) {
    if (!/^[a-f0-9]{64}$/i.test(env.VOD_SECRET_HEX ?? "")) {
      return new Response(null, { status: 503 });
    }
    const secret = Uint8Array.from(env.VOD_SECRET_HEX.match(/../g), (hex) =>
      parseInt(hex, 16),
    );
    return authorizeMedia(
      request,
      sessions(secret),
      async (url) => {
        const cache = caches.default;
        const cached = await cache.match(url.href);
        if (cached) return cached;
        const object = await env.MEDIA.get(url.pathname.slice(1));
        if (!object) return new Response(null, { status: 404 });
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set("Cache-Control", "public, max-age=3600");
        const media = new Response(object.body, { headers });
        ctx.waitUntil(cache.put(url.href, media.clone()));
        return media;
      },
      guard,
    );
  },
};
