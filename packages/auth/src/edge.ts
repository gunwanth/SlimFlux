import type { PlaybackPolicy as GatewayPolicy } from "./gateway/policy.js";
import type {
  RateOptions as LocalOptions,
  RequestGuard as Guard,
} from "./limit.js";
export { rateLimit } from "./limit.js";
export interface RateOptions extends LocalOptions {}
export type RequestGuard = Guard;
export {
  authorizeMedia,
  privatePlayback,
  mediaPath,
} from "./gateway/routes.js";
import type { SignedPolicy as OriginPolicy } from "./gateway/origin.js";
export interface SignedPolicy extends OriginPolicy {}
export { signedPlayback } from "./gateway/origin.js";
export interface PlaybackPolicy extends GatewayPolicy {}
