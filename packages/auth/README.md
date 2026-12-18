# @slimflux/video-auth

Authorize access to manifests, fragments and AES keys using your application's identity and entitlement checks. [Installation](https://github.com/gunwanth/SlimFlux#installation) · [Route reference](https://github.com/gunwanth/SlimFlux/blob/main/docs/API.md)

## Issue and verify a viewer session

ESM and CommonJS with Web Crypto. Keep the random signing secret on your server and trusted edge only.

```js
import { sessions, assetId } from '@slimflux/video-auth'
const auth = sessions(crypto.getRandomValues(new Uint8Array(32)))
const asset = assetId()
const {token} = await auth.issue(asset,'viewer-id','viewer',900)
const claims = await auth.verify(token,asset,'viewer')
```

Persist the secret across instances. Authenticate and check entitlement before issuance and renewal. Use a Secure HttpOnly cookie named vod. Verify upload sessions separately with scope upload. Call auth.keyResponse(token,asset,keyId,lookup) with a lookup bound to both identifiers. The /edge export provides authorizeMedia(request,auth,serve) for generated media paths before cache access.

Optional /azure needs @azure/storage-blob. The Node.js /aws adapter loads @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner for S3 signing. Only cloudFront needs @aws-sdk/cloudfront-signer. Cloud signing helpers do not configure private origins or validate CDN deployments.

## Private HLS routes

```js
import { localPlayback } from '@slimflux/video-auth/local'
import { sessions } from '@slimflux/video-auth'
import { rateLimit } from '@slimflux/video-auth/edge'

// Inject these functions from your application. The signing key must be private
// and stable across processes. Supply at least 32 random bytes.
export function handler(outputDirectory, signingKey, identify, canView, clientKey) {
  return localPlayback(outputDirectory, {
    guard: rateLimit({ clientKey, maxFailures: 10, maxRequests: 300 }),
    auth: sessions(signingKey), identify, canView, ttlSeconds: 300
  })
}
```

## Limit unauthorized requests

Construct the handler once per process. Supply a synchronous `clientKey(request)` from trusted connection metadata, such as a socket peer address bound to the Request by your server. Never trust an arbitrary forwarding header, cookie, asset ID or bearer token as the key. Missing keys return 403. Without a configured guard the library has no client quota.

Pass the same guard to privatePlayback, localPlayback or azurePlayback. For standalone media use `authorizeMedia(request, auth, serve, guard)`. For your own upload route create a separate guard and use `uploadGuard(request, () => authenticateAndUpload(request))` before reading the body. Always check identity, upload scope and permission inside that callback.

Each client gets a fixed 60 second window by default. Ten 401/403 responses or 300 attempts trigger 429 with Retry-After. Pending requests reserve failure slots, so tune maxFailures above expected parallel HLS requests. Success releases a slot without clearing prior failures. At 10,000 tracked clients new clients receive 503 until space expires. Configure windowMs, maxClients, maxFailures and maxRequests for your workload.

The limiter lives in memory per instance. Multiple workers, restarts and shared addresses affect quotas. Use an upstream shared limiter or a custom RequestGuard for distributed enforcement. Protect session issuance, media and uploads at the gateway as well. Return 401 or 403 for denials instead of throwing. Direct signing helpers do not enforce HTTP quotas. S3 signing accepts 1–3600 seconds.

Mount the returned Request-to-Response function on the same HTTPS origin as the player. POST /session/{asset} calls identify(request) for your authenticated subject or null. canView(subject,asset,sessionId?) must check entitlement, including revocation when a session ID is supplied. The handler rechecks access on each GET under /{asset}/ and /keys/{asset}/{keyId}. It expects a private worker output directory containing one folder per asset with media/, result.json and the key file. Never serve that directory directly.

For a private Azure container use azurePlayback(service,container,{auth,identify,canView,readKey}) from @slimflux/video-auth/azure. Supply an identity-authenticated BlobServiceClient. readKey(asset,keyId,viewer) must look up both identifiers in private storage and return exactly 16 bytes or undefined. The gateway signs each authorized media blob separately and proxies its bytes without exposing a SAS to the player. Use the /edge export privatePlayback with readMedia and readKey for other backends.

The exported isUuid checks canonical lowercase UUIDs with RFC variant and versions 1–8. UUIDs identify objects. Access requires a valid session and entitlement. The gateway sets a separate HttpOnly cookie per asset.

## Shared quotas

Redis is optional. The SDK never opens a connection. Import `redisRateLimit` from `@slimflux/video-auth/redis`. Pass a trusted clientKey and an async command function forwarding Redis commands to a server-side connection, for example `command: (name, ...args) => redis.call(name, ...args)`. Configure bounded connection and command timeouts. Use a distinct key prefix per service and tenant in clientKey. This guard reserves pending checks atomically, rejects excess requests with 429 and returns 503 when a reservation fails. Counters expire automatically. Use a dedicated Redis memory budget.

Azure origin signers share in-flight delegation-key requests and reuse a key within a signer instance. Create separate signers per account and identity. Dispose of the instance on identity rotation. Each authorized object still receives its own short-lived read signature.
