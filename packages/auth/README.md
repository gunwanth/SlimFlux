# @slimflux/video-auth

**0.1.0-alpha.2** · Authorize private HLS playback from the first playlist request through the last fragment and AES key. Your application authenticates users and decides who can watch each asset. SlimFlux issues short-lived sessions and checks them on each request.

[Entry points](#entry-points) · [HTTP routes](#http-routes) · [Sessions](#issue-and-verify-tokens) · [Rate limits](#rate-limits) · [Cloud storage](#private-cloud-storage)

## Key rotation and revocation

Keep both signing keys on the server. Use at least 32 random bytes for each key. Recheck the session on every playlist, initialization file, segment and key request, including cache hits. Install `@azure/storage-blob` before importing the Azure subpath.

Pass `{ previous: { secret: oldKey, until: deadlineMs }, isRevoked, onAudit }` as the second argument to `sessions`. Only the new key issues sessions. `isRevoked` must resolve `false` to allow access. `onAudit` reports session decisions. Azure client factories resolve at adapter construction.

## Serve a private video

```sh
npm install @slimflux/video-auth
```

Use Node.js 22+ for this example. You need an existing login system, an access check, and a private directory produced by [video-server](https://www.npmjs.com/package/@slimflux/video-server) using `local('./private')`. No Redis or cloud account is required.

The following factory returns a Fetch API handler. Create it **once per process** and pass each matching `Request` to it. Send the resulting `Response` unchanged, including `Set-Cookie`.

```js
import { sessions } from '@slimflux/video-auth'
import { localPlayback } from '@slimflux/video-auth/local'
import { rateLimit } from '@slimflux/video-auth/edge'

export function createGateway({ secret, identify, canView, clientKey, readKey }) {
  return localPlayback('./private', {
    layout: 'direct',
    auth: sessions(secret),
    identify,
    canView,
    readKey,
    ttlSeconds: 900,
    guard: rateLimit({ clientKey, maxFailures: 10, maxRequests: 300 })
  })
}
```

The following inputs come from your application.

| Input | Contract |
| --- | --- |
| `secret` | A private `Uint8Array` of at least 32 random bytes. Persist it in a secret manager and share it across trusted instances. |
| `identify(request)` | Async. Verify the application login and return a nonempty user ID (up to 256 characters) or `null`. |
| `canView(subject, asset, sessionId?)` | Async. Return `true` only for an entitled viewer. Check revocation when a session ID is present. |
| `clientKey(request)` | Synchronous. Resolve a stable client identifier from trusted server or gateway metadata. Never use a raw forwarded header or bearer token. |
| `readKey(asset, keyId, viewer)` | Needed for encrypted direct output. Fetch exactly 16 bytes as a `Uint8Array` by both IDs, or return `undefined`. Keep keys outside the media tree. |

Use the same absolute storage root on both sides if the encoder and gateway have different working directories. The default `layout: 'worker'` expects `<asset>/media/`, `result.json` and a matching `<keyId>.key` inside the asset directory. Direct output has `<asset>/master.m3u8`. Never expose the whole root as static files.

## HTTP routes

Mount the handler at the origin root over HTTPS. HTTP is accepted on loopback only. Forward the original path. A framework prefix such as `/api` must be stripped before dispatch, and the generated media paths must reach the same handler.

| Method and path | Result |
| --- | --- |
| `POST /session/{asset}` | Checks login and entitlement. Returns `{ manifest, expiresAt }` and sets an asset-specific cookie. |
| `GET /{asset}/master.m3u8` | Adaptive master playlist |
| `GET /{asset}/{height}/index.m3u8` | Rendition playlist |
| `GET /{asset}/{height}/init.mp4` and `seg*.m4s` in the same directory | Initialization and media fragments |
| `GET /keys/{asset}/{keyId}` | Authorized AES key with private, no-store caching |

`{asset}` is the lowercase UUID returned by `processVideo`. A session POST with an `Origin` header must match the request origin. The gateway sets `vod-<asset>` with HttpOnly, SameSite=Strict and Secure on HTTPS. The browser sends it on subsequent requests. Never return a signing secret or storage credentials to the player.

Use this function in your browser application with [video-playback](https://www.npmjs.com/package/@slimflux/video-playback).

```js
export async function refresh(assetId) {
  const response = await fetch('/session/' + encodeURIComponent(assetId), {
    method: 'POST', credentials: 'same-origin'
  })
  if (!response.ok) throw new Error('Session denied: ' + response.status)
  return response.json()
}
```

Pass `refresh: () => refresh(assetId)` to `mount`. The manifest URL stays stable. `expiresAt` is Unix time in **milliseconds**. The gateway checks viewer access again on media and key reads.

## Entry points

All public paths support ESM, CommonJS and TypeScript. For example, `const { sessions } = require('@slimflux/video-auth')`. The manifest declares Node.js 22+. The root and edge APIs use Web Crypto and Web Fetch primitives.

| Import | Exports | Requirements |
| --- | --- | --- |
| `@slimflux/video-auth` | `assetId`, `isUuid`, `sessions` | Web Crypto and a trusted secret for signing |
| `@slimflux/video-auth/local` | `localPlayback` | Node filesystem access to private output |
| `@slimflux/video-auth/edge` | `privatePlayback`, `signedPlayback`, `authorizeMedia`, `mediaPath`, `rateLimit` | Fetch APIs. Provide your storage and identity callbacks. |
| `@slimflux/video-auth/redis` | `redisRateLimit` | Inject a connected Redis client with scripting support |
| `@slimflux/video-auth/azure` | `azureOrigin`, `azurePlayback` | `@azure/storage-blob@^12.34.0` |
| `@slimflux/video-auth/aws` | `s3Origin`, `cloudFront` | Node and the provider-specific peers below |

Root types include `Claims`, `Scope`, `OriginSigner` and `ViewerSigner`. Import `PlaybackPolicy`, `SignedPolicy`, `RateOptions` and `RequestGuard` from `/edge` using `import type`.

## Issue and verify tokens

For your own upload endpoint, authenticate the user, check upload permission and bind the new UUID to that owner. Verify the expected asset and scope before accepting bytes.

```js
import { assetId, isUuid, sessions } from '@slimflux/video-auth'

export async function issueUpload(secret, subject) {
  const auth = sessions(secret)
  const asset = assetId()
  const { token } = await auth.issue(asset, subject, 'upload', 300)
  return { asset, token }
}

export async function verifyUpload(secret, asset, token) {
  if (!isUuid(asset)) return null
  return sessions(secret).verify(token, asset, 'upload')
}
```

`isUuid` checks canonical lowercase UUIDs (versions 1–8). Anyone can supply a UUID. Require a valid token and current permissions. `verify` returns claims or `null`. Scopes are `upload` and `viewer`. Lifetimes are 1–86,400 seconds, default 900. `auth.keyResponse(token, asset, keyId, lookup)` verifies viewer scope before calling your key lookup.

## Rate limits

Rate limiting is opt-in. The in-memory guard defaults to 300 requests or 10 failures (401/403) per client per 60 seconds. Pending requests reserve failure slots. Allow enough parallelism for HLS. A missing client key returns 403, an exceeded quota returns 429 with `Retry-After`, and a full client map (10,000 by default) returns 503 for new clients. Use a separate guard for uploads.

For a shared quota, replace the guard with the following adapter. Supply your own connected client, e.g. ioredis. The SDK opens no Redis connection.

```js
import { redisRateLimit } from '@slimflux/video-auth/redis'

export function sharedGuard(redis, clientKey) {
  return redisRateLimit({
    clientKey,
    command: (name, ...args) => redis.call(name, ...args)
  })
}
```

Namespace client keys by service and tenant. Permit `EVALSHA` and `EVAL`, set bounded timeouts and monitor Redis memory. Reservation failure returns 503.

## Private cloud storage

Create one reusable policy with `auth: sessions(secret)`, `identify`, `canView` and `readKey`, plus an optional `guard`. Return `undefined` from `readKey` for clear media. Signers and provider credentials stay on the server.

**Azure Blob Storage** needs a private container and an identity-authenticated `BlobServiceClient` with permission to request user delegation keys and read blobs. The gateway proxies each authorized object using a short-lived read SAS.

```js
import { azurePlayback } from '@slimflux/video-auth/azure'

export const blobGateway = (service, container, policy) =>
  azurePlayback(service, container, policy)
```

**Amazon S3** needs `@aws-sdk/client-s3@^3.1191.0` and `@aws-sdk/s3-request-presigner@^3.1191.0`. Provide an authorized `S3Client` and a private bucket.

```js
import { s3Origin } from '@slimflux/video-auth/aws'
import { signedPlayback } from '@slimflux/video-auth/edge'

export const bucketGateway = (client, bucket, policy) =>
  signedPlayback(s3Origin(client, bucket), policy)
```

For CloudFront signed cookies install `@aws-sdk/cloudfront-signer@^3.1185.0`. Call `cloudFront(httpsOrigin, keyPairId, privateKey).cookies(asset, expires)` with an HTTPS origin without a trailing slash and a future `Date`. Configure your distribution, trusted key group and private origin separately.

For custom storage use `privatePlayback({ ...policy, readMedia })`. Return a `Response` from `readMedia(object, viewer, signal)`. For a media-only gateway, `mediaPath(path)` recognizes generated paths and `authorizeMedia(request, auth, serve, guard)` validates the viewer token. Enforce your current entitlement rules in `serve` before cache access.

[API reference](https://github.com/gunwanth/SlimFlux/blob/main/docs/API.md) · [Security policy](https://github.com/gunwanth/SlimFlux/blob/main/SECURITY.md) · MIT
