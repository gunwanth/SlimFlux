export type Scope = "upload" | "viewer";
export interface Claims {
  asset: string;
  subject: string;
  scope: Scope;
  session: string;
  expiresAt: number;
}
export const assetId = () => crypto.randomUUID();
// Canonical lower-case, RFC variant, versions 1–8. Reject nil and max UUIDs.
export function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  );
}
export interface OriginSigner {
  sign(object: string, ttlSeconds: number): Promise<string>;
}
export interface ViewerSigner {
  cookies(asset: string, expires: Date): Record<string, string>;
}
const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
const utf = new TextEncoder();
export function sessions(secret: Uint8Array, now = Date.now) {
  if (secret.length < 32) throw Error("Use at least 32 random bytes");
  const key = crypto.subtle.importKey(
    "raw",
    new Uint8Array(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  async function verify(
    token: string,
    asset: string,
    scope: Scope,
  ): Promise<Claims | null> {
    try {
      if (
        !isUuid(asset) ||
        typeof token !== "string" ||
        token.length > 4096 ||
        !/^[\w-]+\.[\w-]{43}$/.test(token)
      )
        return null;
      const [data, sig] = token.split(".");
      if (encode(decode(sig)) !== sig) return null;
      if (
        !(await crypto.subtle.verify(
          "HMAC",
          await key,
          decode(sig),
          utf.encode(data),
        ))
      )
        return null;
      const c: Claims = JSON.parse(new TextDecoder().decode(decode(data)));
      return c.asset === asset &&
        isUuid(c.session) &&
        typeof c.subject === "string" &&
        c.subject.trim().length > 0 &&
        (scope === "upload" || scope === "viewer") &&
        c.scope === scope &&
        Number.isSafeInteger(c.expiresAt) &&
        c.expiresAt > now()
        ? c
        : null;
    } catch {
      return null;
    }
  }
  return {
    verify,
    async issue(
      asset: string,
      subject: string,
      scope: Scope,
      ttlSeconds = 900,
    ) {
      if (
        !isUuid(asset) ||
        (scope !== "viewer" && scope !== "upload") ||
        typeof subject !== "string" ||
        !subject.trim() ||
        subject.length > 256 ||
        !Number.isSafeInteger(ttlSeconds) ||
        ttlSeconds < 1 ||
        ttlSeconds > 86400
      )
        throw Error("Invalid session");
      const claims: Claims = {
        asset,
        subject,
        scope,
        session: crypto.randomUUID(),
        expiresAt: now() + ttlSeconds * 1000,
      };
      const data = encode(utf.encode(JSON.stringify(claims)));
      return {
        claims,
        token:
          data +
          "." +
          encode(
            new Uint8Array(
              await crypto.subtle.sign("HMAC", await key, utf.encode(data)),
            ),
          ),
      };
    },
    async keyResponse(
      token: string,
      asset: string,
      keyId: string,
      lookup: (
        asset: string,
        keyId: string,
        viewer: Claims,
      ) => Promise<Uint8Array | undefined>,
    ) {
      const viewer = await verify(token, asset, "viewer");
      const key =
        viewer && isUuid(keyId) && (await lookup(asset, keyId, viewer));
      const headers = {
        "Cache-Control": "private, no-store",
        "Content-Type": "application/octet-stream",
      };
      return key && key.length === 16
        ? new Response(new Uint8Array(key), { headers })
        : new Response(null, { headers, status: 403 });
    },
  };
}
