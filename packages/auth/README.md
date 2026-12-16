# @slimflux/video-auth

Authorize access to manifests, fragments and AES keys using your application's identity and entitlement checks. [Workspace setup](https://github.com/gunwanth/SlimFlux#quick-start) · [Route reference](https://github.com/gunwanth/SlimFlux/blob/main/API.md)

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

Optional /azure needs @azure/storage-blob. Optional /aws needs @aws-sdk/client-s3, @aws-sdk/s3-request-presigner and @aws-sdk/cloudfront-signer. Cloud signing helpers do not configure private origins or validate CDN deployments.

## Private HLS routes

```js
import { localPlayback } from '@slimflux/video-auth/local'
import { sessions } from '@slimflux/video-auth'

// Inject these functions from your application. The signing key must be private
// and stable across processes. Supply at least 32 random bytes.
export function handler(outputDirectory, signingKey, identify, canView) {
  return localPlayback(outputDirectory, {
    auth: sessions(signingKey), identify, canView, ttlSeconds: 300
  })
}
```

Mount the returned Request-to-Response function on the same HTTPS origin as the player. POST /session/{asset} calls identify(request) for your authenticated subject or null. canView(subject,asset,sessionId?) must check entitlement, including revocation when a session ID is supplied. The handler rechecks access on each GET under /{asset}/ and /keys/{asset}/{keyId}. It expects a private worker output directory containing one folder per asset with media/, result.json and the key file. Never serve that directory directly.

For a private Azure container use azurePlayback(service,container,{auth,identify,canView,readKey}) from @slimflux/video-auth/azure. Supply an identity-authenticated BlobServiceClient. readKey(asset,keyId,viewer) must look up both identifiers in private storage and return exactly 16 bytes or undefined. The gateway signs each authorized media blob separately and proxies its bytes without exposing a SAS to the player. Use the /edge export privatePlayback with readMedia and readKey for other backends.

The exported isUuid checks canonical lowercase UUIDs with RFC variant and versions 1–8. UUIDs identify objects. Access requires a valid session and entitlement. The reference implementation uses one active vod cookie per origin.
