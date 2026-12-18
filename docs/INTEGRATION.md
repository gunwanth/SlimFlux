# Upload, storage and playback

## Build from a terminal

Use Node.js 22+ with optional npm dependencies enabled. These commands work from the repository root in PowerShell and POSIX shells. In PowerShell you can use `npm.cmd` if the script execution policy blocks npm.ps1.

```sh
node --version
npm --version
npm ci --ignore-scripts --include=optional
npm run packages
npm run doctor
node --input-type=module -e "import {DEFAULT_MAX_BYTES} from '@slimflux/video-server'; console.log(DEFAULT_MAX_BYTES)"
node -e "console.log(require('@slimflux/video-auth').assetId())"
node examples/encode.mjs "path to/video.mp4"
```

The encoder writes encrypted HLS to `.vod/media/<asset-uuid>/` and a 16-byte AES key to `.vod/keys/<asset-uuid>/<key-uuid>.key`. Persist both privately. It prints the UUID, relative manifest, key ID and compression totals. Use a fresh UUID for each upload. With an existing file, use processVideo to avoid staging it twice.

### PowerShell

```powershell
$env:SLIMFLUX_STORAGE = 'local'
$env:SLIMFLUX_MAX_BYTES = '107374182400'
$env:SLIMFLUX_CRF = '24'
node examples/encode.mjs 'D:/videos/input.mp4'
```

### Bash or zsh

```sh
export SLIMFLUX_STORAGE=local
export SLIMFLUX_MAX_BYTES=107374182400
export SLIMFLUX_CRF=24
node examples/encode.mjs "./videos/input.mp4"
```

The demo no longer reads a hidden file automatically. Load a trusted file explicitly with `node --env-file=.env.media examples/encode.mjs "clip.mp4"`. Existing shell values take precedence. FFMPEG_PATH and FFPROBE_PATH override the packaged binaries. These examples affect the current process or shell only.

| SLIMFLUX_STORAGE | Private destination and server configuration |
| --- | --- |
| local (default) | SLIMFLUX_OUTPUT selects a private directory. Use localPlayback with layout set to direct. |
| azure | Supply AZURE_CONTAINER_SAS_URL through a secret store. The URL must identify one private HTTPS container with the permissions needed for listing uncommitted blocks, writing and checking properties. |
| s3 | Set SLIMFLUX_BUCKET and AWS_REGION. The AWS client uses its default server credential chain. |
| r2 | Set SLIMFLUX_BUCKET, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY. |

SLIMFLUX_KEYS selects a separate private key directory for all four destinations. The CLI uses the workspace's installed peers. Supply SLIMFLUX_ASSET_ID only when your server already reserved a canonical lowercase UUID. Never let a user supply the provider endpoint, tokens, executable paths or destination directory.

The Compose worker uses local storage on its isolated network and accepts SLIMFLUX_MAX_BYTES and SLIMFLUX_CRF. It reads `/data/input/<uuid>.mp4` and publishes `/data/output/<uuid>/media/master.m3u8`. Use the default worker layout for localPlayback. For cloud output run the CLI or a processVideo job with the desired adapter on a host allowed to reach the provider.

## Raw uploads in Node and TypeScript

Use a streaming server with sufficient storage and request time. Authenticate, check the upload scope for the assigned UUID and enforce quotas before reading the body. The handler below expects a raw video stream. For multipart forms pass only the parsed file stream and its file length.

```ts
import type { IncomingMessage } from 'node:http'
import { processUpload, type Storage } from '@slimflux/video-server'

export function encode(req: IncomingMessage, assetId: string, storage: Storage, signal: AbortSignal) {
  const length = req.headers['content-length']
  return processUpload({
    body: req, assetId, storage, signal, crf: 24,
    contentLength: length === undefined ? undefined : Number(length)
  })
}
```

This snippet writes clear HLS. See [the encoder](../examples/encode.mjs) for AES key handling. Pass a trusted existing stagingRoot for large incoming files. Set TMPDIR on Unix or TEMP and TMP on Windows for encoder scratch space. Budget for the full source, the largest temporary rendition and any local output. The SDK checks the declared length and counts streamed bytes even when length is absent. The upload is staged before FFprobe starts. Partial cloud uploads may need cleanup if processing fails. Publish access only after the master is committed.

The default 100 GiB input limit is 107,374,182,400 bytes. Upstream proxies, hosting platforms and storage services have their own limits. For multi-hour transfers use resumable object uploads followed by a worker with a staged source. The SDK does not supply a resumable HTTP endpoint. CRF 18–32 controls H.264 compression. Higher values typically reduce size and quality. `compression.outputBytes` sums all HLS objects including playlists and AES padding. It excludes the source and separate key. Savings can be negative when generating multiple renditions.

## Private objects and signed playback

| Backend | Upload adapter | Playback gateway |
| --- | --- | --- |
| Local | `local(root)` | `localPlayback(root, { ...policy, layout: 'direct' })` |
| Azure | `azure(service.getContainerClient(container))` | `azurePlayback(service, container, policy)` |
| S3 or R2 | `s3(client, bucket)` | `signedPlayback(s3Origin(client, bucket), policy)` |
| Other | Implement `Storage.put` | Implement `OriginSigner.sign` for signed HTTPS GETs or use `privatePlayback` with readMedia |

```ts
import { local } from '@slimflux/video-server'
import { azure } from '@slimflux/video-server/azure'
import { s3, r2 } from '@slimflux/video-server/s3'
import { localPlayback } from '@slimflux/video-auth/local'
import { azurePlayback } from '@slimflux/video-auth/azure'
import { s3Origin } from '@slimflux/video-auth/aws'
import { signedPlayback, rateLimit } from '@slimflux/video-auth/edge'
```

Install the [optional peers](API.md) for the providers you import. For R2 configure the signing S3Client with region `auto` and the same account endpoint as the uploader. Supply auth, identify, canView, readKey and optionally a per-client guard through the [playback policy](../packages/auth/README.md). readKey must check the asset and key IDs against the stored result and use private key storage.

POST `/session/<uuid>` returns an HttpOnly viewer cookie and `/<uuid>/master.m3u8`. Each request is authorized separately, including playlists, init files, fragments and key requests. Azure playback uses an identity-authenticated BlobServiceClient with delegation access. It signs just the requested blob read for up to 60 seconds, bounded by session expiry. The uploader's container SAS is separate. Never expose either credential in the player, Redis, logs or NEXT_PUBLIC variables.

## Optional request limits

Core processing and private playback run without Redis, BullMQ or Docker. Session validation and the application’s canView check still run when guard is omitted. If your gateway already limits requests, omit the SDK guard. For a single process, import rateLimit from @slimflux/video-auth/edge. For shared counters, move the old redisRateLimit import from /edge to /redis.

```ts
import { redisRateLimit } from '@slimflux/video-auth/redis'
import type { RequestGuard } from '@slimflux/video-auth/edge'

export function sharedGuard(
  clientKey: (request: Request) => string | null,
  command: (...args: string[]) => Promise<unknown>
): RequestGuard {
  return redisRateLimit({ clientKey, command })
}
```

Pass the returned function as guard in your playback policy. Use a trusted tenant and client identity. Forward commands to a server-side connection with bounded timeouts. EVALSHA and EVAL run on request admission and completion. Importing the module and creating a guard do not open a connection. The /queue adapter is independent and still requires BullMQ and Redis for background jobs.

## Next.js and React

Use `export const runtime = 'nodejs'` in server routes that import native tools. Keep encoding in a worker when the host limits request duration. In next.config.mjs add `serverExternalPackages: ['@slimflux/video-server']` to the exported config and install native dependencies on the target host. Only import the playback package in client code. Install `hls.js@1` for Media Source playback.

```tsx
"use client"
import { useEffect, useRef } from "react"
import { mount } from "@slimflux/video-playback"

export default function Player({ assetId }: { assetId: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const abort = new AbortController()
    const player = mount(ref.current!, {
      async refresh() {
        const res = await fetch("/session/" + encodeURIComponent(assetId), {
          method: "POST", signal: abort.signal
        })
        if (!res.ok) throw Error("Playback denied")
        return res.json()
      }
    })
    player.catch(() => {
      if (!abort.signal.aborted) console.error("Playback unavailable")
    })
    return () => {
      abort.abort()
      void player.then(p => p.destroy(), () => {})
    }
  }, [assetId])
  return <video key={assetId} ref={ref} controls playsInline />
}
```

Verified on Windows with Node 22.23.1. npm 9.9.4 installed the archives and loaded ESM and CommonJS. npm 10.9.8 built the workspace and checked packed imports. npm 11.21.3 installed the archives for a Next.js 16.5.3 Webpack production build with React 19.3.1 and TypeScript 5.9.3. The fixture served the React page and a Node route. Other npm and framework versions remain unverified.
