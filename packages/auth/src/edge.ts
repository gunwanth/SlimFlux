import type { PlaybackPolicy as GatewayPolicy } from "./gateway/policy.js";
export { redisRateLimit } from "./redis.js";
export { rateLimit, type RateOptions, type RequestGuard } from "./limit.js";
export {
  authorizeMedia,
  privatePlayback,
  mediaPath,
} from "./gateway/routes.js";
import type { SignedPolicy as OriginPolicy } from "./gateway/origin.js";
export interface SignedPolicy extends OriginPolicy {}
export { signedPlayback } from "./gateway/origin.js";
export interface PlaybackPolicy extends GatewayPolicy {}
