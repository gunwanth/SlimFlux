import type { Session, PlayerOptions } from "./types.js";
export function sessionPolicy(
  video: HTMLVideoElement,
  options: PlayerOptions,
  first: Session,
) {
  const base =
    video.ownerDocument?.baseURI ??
    globalThis.location?.href ??
    "https://localhost/";
  const origin = globalThis.location?.origin ?? new URL(base).origin;
  const allowed = new Set(options.allowedOrigins);
  function validateUrl(value: string) {
    if (typeof value !== "string" || !value.trim())
      throw Object.assign(Error("Invalid media URL"), {
        code: "SESSION_INVALID",
        retryable: false,
      });
    const url = URL.canParse(value, base) ? new URL(value, base) : null;
    if (
      !url ||
      url.username ||
      url.password ||
      (url.protocol !== "https:" &&
        !(
          url.protocol === "http:" &&
          ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
        )) ||
      (url.origin !== origin &&
        !(url.protocol === "https:" && allowed.has(url.origin)))
    )
      throw Object.assign(Error("Untrusted media URL"), {
        code: "SESSION_INVALID",
        retryable: false,
      });
    return url.href;
  }
  const manifest = validateUrl(first.manifest);
  function lifetime(session: Session) {
    const remaining = session.expiresAt - Date.now();
    if (
      !Number.isSafeInteger(session.expiresAt) ||
      remaining < 500 ||
      validateUrl(session.manifest) !== manifest
    )
      throw Object.assign(Error("Expired or changed session"), {
        code: "SESSION_INVALID",
        retryable: false,
      });
    return remaining;
  }
  lifetime(first);
  return { manifest, lifetime, validateUrl };
}
