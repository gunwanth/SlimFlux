import type { Claims, sessions } from "../index.js";
import type { RequestGuard } from "../limit.js";
export interface PlaybackPolicy {
  guard?: RequestGuard;
  auth: ReturnType<typeof sessions>;
  identify: (request: Request) => Promise<string | null>;
  canView: (
    subject: string,
    asset: string,
    sessionId?: string,
  ) => Promise<boolean>;
  readMedia: (
    object: string,
    viewer: Claims,
    signal: AbortSignal,
  ) => Promise<Response>;
  readKey: (
    asset: string,
    keyId: string,
    viewer: Claims,
  ) => Promise<Uint8Array | undefined>;
  ttlSeconds?: number;
}
