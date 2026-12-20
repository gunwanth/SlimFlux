import { isUuid } from "./core.js";
export { isUuid };
export type Scope = "upload" | "viewer";
export interface Claims {
  asset: string;
  subject: string;
  scope: Scope;
  session: string;
  expiresAt: number;
}
export interface OriginSigner {
  sign(object: string, ttlSeconds: number): Promise<string>;
}
export interface ViewerSigner {
  cookies(asset: string, expires: Date): Record<string, string>;
}
export const assetId = () => crypto.randomUUID();
const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
const decode = (value: string) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );

export type Decision =
  | "SESSION_ALLOWED"
  | "SESSION_DENIED"
  | "SESSION_REVOKED"
  | "REVOCATION_UNAVAILABLE";
export interface SessionOptions {
  now?: () => number;
  previous?: { secret: Uint8Array; until: number };
  isRevoked?: (claims: Readonly<Claims>) => Promise<boolean>;
  onAudit?: (event: {
    action: "issue" | "verify";
    code: Decision;
    allowed: boolean;
    asset: string;
    scope: Scope;
    session?: string;
  }) => void;
}
export function sessions(
  secret: Uint8Array,
  config: SessionOptions | (() => number) = {},
) {
  const {
    now = Date.now,
    previous,
    isRevoked,
    onAudit,
  }: SessionOptions = typeof config === "function" ? { now: config } : config;
  function audit(
    action: "issue" | "verify",
    asset: string,
    scope: Scope,
    c: Claims | null,
    code: Decision = c ? "SESSION_ALLOWED" : "SESSION_DENIED",
  ) {
    try {
      onAudit?.({
        action,
        asset: isUuid(asset) ? asset : "",
        scope,
        code,
        allowed: !!c,
        session: c?.session,
      });
    } catch {
      /* telemetry is optional */
    }
  }
  function importKey(secret: Uint8Array) {
    if (!(secret instanceof Uint8Array) || secret.length < 32)
      throw Object.assign(Error("Use at least 32 random bytes"), {
        code: "INVALID_SIGNING_KEY",
        retryable: false,
      });
    return crypto.subtle.importKey(
      "raw",
      new Uint8Array(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
  }
  const utf = new TextEncoder(),
    key = importKey(secret),
    until = previous?.until ?? 0;
  if (previous && !Number.isSafeInteger(until))
    throw Object.assign(Error("Invalid rotation deadline"), {
      code: "INVALID_ROTATION",
      retryable: false,
    });
  const prior = previous ? importKey(previous.secret) : undefined;
  async function check(
    token: string,
    asset: string,
    scope: Scope,
    context: { deadline: number },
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
      const valid = async (k: Promise<CryptoKey>) =>
        crypto.subtle.verify("HMAC", await k, decode(sig), utf.encode(data));
      if (!(await valid(key))) {
        if (!prior || now() >= until || !(await valid(prior)) || now() >= until)
          return null;
        context.deadline = until;
      }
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
  async function verify(token: string, asset: string, scope: Scope) {
    const context = { deadline: Infinity };
    let claims = await check(token, asset, scope, context);
    let code: Decision = "SESSION_DENIED";
    if (claims && isRevoked) {
      try {
        if ((await isRevoked(Object.freeze({ ...claims }))) !== false) {
          claims = null;
          code = "SESSION_REVOKED";
        }
      } catch {
        claims = null;
        code = "REVOCATION_UNAVAILABLE";
      }
    }
    if (claims && now() >= Math.min(claims.expiresAt, context.deadline))
      claims = null;
    audit("verify", asset, scope, claims, claims ? "SESSION_ALLOWED" : code);
    return claims;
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
        throw Object.assign(Error("Invalid session"), {
          code: "SESSION_INVALID",
          retryable: false,
        });
      const claims: Claims = {
        asset,
        subject,
        scope,
        session: crypto.randomUUID(),
        expiresAt: now() + ttlSeconds * 1000,
      };
      const data = encode(utf.encode(JSON.stringify(claims)));
      audit("issue", asset, scope, claims);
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
