# SlimFlux

[Website](https://slimflux.slimflux.workers.dev/) · [Documentation](https://slimflux.slimflux.workers.dev/docs/) · [Release notes](https://slimflux.slimflux.workers.dev/releases/)

**Private adaptive video for TypeScript and JavaScript applications**

[![SDK version](https://img.shields.io/badge/SDK-0.1.0--alpha.2-087f6a)](packages/server/package.json)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-417E38)](#compatibility)
[![Modules](https://img.shields.io/badge/modules-ESM%20%2B%20CommonJS-3178C6)](#imports)
[![License](https://img.shields.io/badge/license-MIT-364152)](LICENSE)

Encode a private video once, authorize each viewer through your application, and let the browser adapt to available bandwidth. SlimFlux packages FFmpeg and ffprobe for supported hosts and keeps cloud credentials on the server.

**3 packages** · **11 entry points** · **100 GiB default source limit** · **Up to 5 HLS renditions** · **Optional AES-128**

[Installation](#installation) · [Imports](#imports) · [CLI](#cli) · [SDK integration](#sdk-integration) · [Storage](#storage) · [System design](#system-design) · [Compatibility](#compatibility) · [Verification](#verification)

## Installation

SlimFlux `0.1.0-alpha.2` is a prerelease. Use the commands below for the default release or append `@0.1.0-alpha.2` to pin the SDK version. See the [release notes](docs/ALPHA-2.md) and [error and retry guide](docs/STATE-FLOWS.md).

```sh
# Backend
npm install --include=optional @slimflux/video-server @slimflux/video-auth

# Browser
npm install @slimflux/video-playback hls.js@^1.7.5
```

| Package | Install it in | Responsibility |
| --- | --- | --- |
| [`@slimflux/video-server`](packages/server/README.md) | Node.js API or worker | Probe files, stage streams, compress, encrypt and store HLS |
| [`@slimflux/video-auth`](packages/auth/README.md) | Trusted backend or compatible edge runtime | Issue sessions, check permissions, proxy private media and serve keys |
| [`@slimflux/video-playback`](packages/playback/README.md) | Browser application | Attach HLS, refresh sessions, select quality and report buffering |

### Build local archives for testing

From the SlimFlux repository root, use Node.js 22+ and npm. Keep optional dependencies enabled for the native binaries.

```sh
npm ci --ignore-scripts --include=optional
npm run packages
npm run check-pack
```

The build writes three `.tgz` files to the repository root. The package check validates their SHA-512 receipts and exercises ESM, CommonJS and TypeScript imports.

### Install local archives in an application

The commands below assume `SlimFlux/` and your application are sibling directories. Run **one** command in your application. This example installs the encoding and authorization packages together. You can install each archive independently.

```sh
# npm
npm install ../SlimFlux/slimflux-video-server-0.1.0-alpha.2.tgz ../SlimFlux/slimflux-video-auth-0.1.0-alpha.2.tgz

# pnpm
pnpm add file:../SlimFlux/slimflux-video-server-0.1.0-alpha.2.tgz file:../SlimFlux/slimflux-video-auth-0.1.0-alpha.2.tgz

# Yarn
yarn add file:../SlimFlux/slimflux-video-server-0.1.0-alpha.2.tgz file:../SlimFlux/slimflux-video-auth-0.1.0-alpha.2.tgz

# Bun
bun add file:../SlimFlux/slimflux-video-server-0.1.0-alpha.2.tgz file:../SlimFlux/slimflux-video-auth-0.1.0-alpha.2.tgz
```

For browser playback, install the player and its optional Media Source peer. Native HLS is available on supported browsers. A frontend consuming an existing playback API needs no FFmpeg binaries.

```sh
npm install ../SlimFlux/slimflux-video-playback-0.1.0-alpha.2.tgz hls.js@^1.7.5
```

## Imports

Local video processing and private playback require no Redis or BullMQ. Add a guard only where needed. For distributed limits, move `redisRateLimit` from `@slimflux/video-auth/edge` to [`@slimflux/video-auth/redis`](docs/INTEGRATION.md#optional-request-limits).

Import only the entry points that run in the current environment. The package export maps select `.js` and `.d.ts` for ESM or `.cjs` and `.d.cts` for CommonJS.

| Entry point | Main exports | Runtime or optional peer |
| --- | --- | --- |
| `@slimflux/video-server` | `processVideo`, `processUpload`, `probe`, `doctor`, `local`, `ladder` | Node.js with packaged FFmpeg and ffprobe |
| `@slimflux/video-server/queue` | `createVideoQueue`, `createVideoWorker` | BullMQ 5 and Redis |
| `@slimflux/video-server/azure` | `azure` | Azure Blob ContainerClient |
| `@slimflux/video-server/s3` | `s3`, `r2` | AWS SDK v3 S3 client |
| `@slimflux/video-auth` | `assetId`, `isUuid`, `sessions` | Web Crypto |
| `@slimflux/video-auth/edge` | `privatePlayback`, `signedPlayback`, `authorizeMedia`, `rateLimit`, `mediaPath` | Web Request and Response APIs |
| `@slimflux/video-auth/redis` | `redisRateLimit` | Optional server-side Redis command adapter |
| `@slimflux/video-auth/local` | `localPlayback` | Node.js filesystem |
| `@slimflux/video-auth/azure` | `azureOrigin`, `azurePlayback` | Azure Blob SDK |
| `@slimflux/video-auth/aws` | `s3Origin`, `cloudFront` | AWS S3 client, presigner and CloudFront signer |
| `@slimflux/video-playback` | `mount` | HTML video element, native HLS or hls.js |

```ts
// Node.js with TypeScript or ESM
import { processVideo, local, type Storage } from '@slimflux/video-server'
import { assetId, sessions } from '@slimflux/video-auth'
```

```js
// Node.js with CommonJS
const { processVideo, local } = require('@slimflux/video-server')
const { assetId, sessions } = require('@slimflux/video-auth')
```

## CLI

The encoder runs from the repository checkout. The SDK archives expose library functions and declare no `bin` executable. Use the following commands from the repository root after building.

```sh
node examples/encode.mjs --help
node examples/encode.mjs --version
npm run doctor
node examples/encode.mjs "path to/input.mp4"
```

The encoder prints JSON containing `provider`, `assetId`, `manifest`, `keyId` and `compression`. It encrypts fragments and writes the AES key separately. Save the returned asset and key IDs in your application. Use `--` before a filename beginning with a dash.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `SLIMFLUX_STORAGE` | `local` | Select `local`, `azure`, `s3` or `r2` |
| `SLIMFLUX_OUTPUT` | `.vod/media` | Local media destination |
| `SLIMFLUX_KEYS` | `.vod/keys` | Private key directory for all CLI providers |
| `SLIMFLUX_ASSET_ID` | Generated UUID | Use an ID previously reserved by the backend |
| `SLIMFLUX_MAX_BYTES` | `107374182400` | Per-source byte limit |
| `SLIMFLUX_CRF` | `24` | H.264 compression, 18–32. Higher values trade quality for size |
| `FFMPEG_PATH`, `FFPROBE_PATH` | Packaged tools | Override executable paths on the server |

See [PowerShell, Bash and provider settings](docs/INTEGRATION.md) for environment files and required credentials. Keep secrets outside source control and browser bundles.

## SDK integration

### 1. Encode on the server

Your application authenticates the uploader and reserves an asset before reading the file. The example below accepts an application-owned key store. Its `save` callback must persist the key under both IDs before returning.

```ts
import { local, processVideo, type Encryption } from '@slimflux/video-server'
import { assetId } from '@slimflux/video-auth'

export async function encode(input: string, save: Encryption['save']) {
  const result = await processVideo({
    input,
    assetId: assetId(),
    storage: local('./private-media'),
    encryption: { save, uri: (asset, key) => `/keys/${asset}/${key}` },
    crf: 24
  })
  return result
}
```

For a raw incoming stream, call `processUpload` with `body` and optional `contentLength` in place of `input`. It counts actual bytes and stages the complete source before probing. Allow space for the source, the largest temporary rendition and any local output. The host must implement resumable transfers separately. See [streaming input](docs/INTEGRATION.md#raw-uploads-in-node-and-typescript).

### 2. Connect the private gateway

The application supplies a stable signing secret, authenticated identity, entitlement checks, private key lookup and a trusted client identifier. Construct the handler once so rate limits persist between requests.

```ts
import { sessions } from '@slimflux/video-auth'
import { localPlayback } from '@slimflux/video-auth/local'
import { rateLimit, type PlaybackPolicy, type RateOptions } from '@slimflux/video-auth/edge'

type Access = Pick<PlaybackPolicy, 'identify' | 'canView' | 'readKey'>

export function gateway(secret: Uint8Array, access: Access, clientKey: RateOptions['clientKey']) {
  return localPlayback('./private-media', {
    ...access,
    layout: 'direct',
    auth: sessions(secret),
    guard: rateLimit({ clientKey }),
    ttlSeconds: 900
  })
}
```

Mount this Request-to-Response handler on a trusted HTTPS origin. Use at least 32 random bytes for the secret. A UUID identifies a resource. Each request still requires authorization. See [client identity and rate limits](packages/auth/README.md#limit-unauthorized-requests) for shared-address and multi-instance deployment.

| Request | Behavior |
| --- | --- |
| `POST /session/{asset}` | Authenticate, check entitlement and return a manifest path, expiry and HttpOnly viewer cookie |
| `GET /{asset}/master.m3u8` | Return available renditions after viewer validation |
| `GET /{asset}/{height}/…` | Authorize the variant playlist, initialization file or fragment |
| `GET /keys/{asset}/{keyId}` | Check both identifiers and return exactly 16 key bytes with private, no-store caching |

### 3. Mount in the browser

```ts
import { mount } from '@slimflux/video-playback'

export function attach(video: HTMLVideoElement, asset: string) {
  return mount(video, {
    async refresh() {
      const res = await fetch('/session/' + encodeURIComponent(asset), { method: 'POST' })
      if (!res.ok) throw new Error(`Playback session failed (${res.status})`)
      return res.json()
    },
    onBuffer: ({ state, bufferedSeconds }) => console.log(state, bufferedSeconds)
  })
}
```

Use `const player = await attach(video, asset)` and call `player.destroy()` when the view closes. The player refreshes the session at 75% of its remaining lifetime. Use `player.quality(-1)` for automatic selection with hls.js.

**React and Next.js** — Mount in a client component after the video ref is ready. Use the Node.js runtime for encoding routes and keep `@slimflux/video-server` external to the browser bundle. See the [React lifecycle and Next.js configuration](docs/INTEGRATION.md#nextjs-and-react).

## Storage

Use the same private destination for writes and authorized reads. Every manifest and media object lives under its asset UUID. The worker and direct local layouts differ.

| Destination | Server write | Authorized read |
| --- | --- | --- |
| Local directory | `local(root)` | `localPlayback(root, { ...policy, layout: 'direct' })` |
| Queue worker | Worker stages the asset and commits by rename | `localPlayback(output, policy)` reads the worker layout |
| Azure Blob | `azure(containerClient)` | `azurePlayback(service, container, policy)` signs each private blob |
| S3 or Cloudflare R2 | `s3(client, bucket)` or `r2(account, bucket, credentials)` | `signedPlayback(s3Origin(client, bucket), policy)` |
| Custom provider | Implement `Storage.put` | Implement `OriginSigner.sign` or supply `readMedia` to `privatePlayback` |

Install the optional peers only where you use them.

```sh
# Queue worker built from this checkout. Published alpha.2 declares BullMQ 5.
npm install bullmq@^6.9.0 ioredis@5.11.1
# Azure
npm install @azure/storage-blob@^12.34.0
# S3 or R2 with signed playback
npm install @aws-sdk/client-s3@^3.1191.0 @aws-sdk/s3-request-presigner@^3.1191.0 @aws-sdk/cloudfront-signer@^3.1185.0
```

Keep the Azure upload SAS separate from playback. The playback gateway uses an identity-authenticated BlobServiceClient to sign a read-only object URL for up to 60 seconds, bounded by the viewer session. The browser receives the object through the gateway. See [storage and request contracts](docs/API.md).

## System design

```mermaid
flowchart LR
  A["Application · authorize upload"] --> B["Private source + UUID"]
  B --> C["FFprobe + FFmpeg"]
  B --> Q["Optional BullMQ job"] --> C
  C --> M["Private HLS storage"]
  C --> K["Private AES key store"]
  P["Browser player"] --> G["Session and entitlement gateway"]
  G --> M
  G --> K
```

FFmpeg generates aligned four-second fragmented MP4 segments at up to 240p, 360p, 480p, 720p and 1080p without upscaling. The encoder measures actual rendition bandwidth and publishes the master last. `compression.outputBytes` includes all published HLS objects. Multiple renditions can exceed the original source size.

The [background worker](deploy/README.md) uses Redis for queue state and progress. Source bytes and AES keys remain outside the job payload.

## Compatibility

| Area | Coverage |
| --- | --- |
| Runtime | Node.js 22+ declared by all three packages. Node 22.23.1 tested locally |
| Imports | ESM, CommonJS and TypeScript declarations for all eleven entry points |
| npm | Local archives tested with npm 9.9.4, 10.9.8 and 11.21.3 |
| Other package managers | pnpm 12.14.0, Yarn Classic 1.22.22 and Bun 1.4.5 installed all three archives on Windows x64. Node.js loaded the packages and verified FFmpeg and ffprobe after each install |
| Frameworks | React 19.3.1, Next.js 16.5.3 with Webpack and TypeScript 5.9.3 in a production-build fixture |
| Native tools | Windows x64, Linux x64/ARM64 and macOS x64/ARM64 packages. Keep optional dependencies enabled |

Bun was tested as an installer. The encoding runtime tested here is Node.js. Install native dependencies on the target machine. See [verification scope](docs/STATUS.md) and [import measurements](docs/PERFORMANCE.md) for limitations.

## Repository map

| Working on | Start here |
| --- | --- |
| Uploads, encoding and publication | [Server](packages/server/src/index.ts) coordinates [pipeline](packages/server/src/pipeline), [media](packages/server/src/media), [HLS](packages/server/src/hls) and [local storage](packages/server/src/storage). Cloud and queue adapters remain separate imports. |
| Viewer access | [Edge policy](packages/auth/src/edge.ts) connects [request handling and origin access](packages/auth/src/gateway) to the application's identity and entitlement checks. |
| Player behavior | [Mount and teardown](packages/playback/src/index.ts), [session validation](packages/playback/src/session.ts) and [buffer events](packages/playback/src/buffer.ts) |
| Operations | [Worker deployment](deploy/README.md), [production readiness](docs/PRODUCTION.md) and [verification history](docs/STATUS.md) |
| Maintenance | [Tests](tests), [build and package checks](scripts) and [CI workflows](.github/workflows) |

Use the package imports above in applications. Source directories are internal and may change.

## Verification

See [dependency injection and release health](docs/RELEASE.md) for runtime costs, optional adapters, security checks and remaining release work.

See [storage and playback on free plans](docs/STORAGE.md) for database-backed media, Supabase Storage, private access and upload limits.

See [stress evaluations](docs/EVALS.md) for resumable upload checks, failure injection, shared Redis quotas and congestion profiles.

| Command | Coverage |
| --- | --- |
| `node --test tests/production.test.mjs` | Upload races, publication recovery, worker metrics and key restoration after a build |
| `node evals/stress.mjs` | Replay protection, storage rollback, denial bursts, encoder comparison and offline Azure signing |
| `npm run guard` | Staged files, dependency policy and guardrail tests |
| `node scripts/cycles.mjs` | After building, check workspace dependencies, TypeScript sources, ESM, CommonJS and declarations for cycles |
| `node scripts/lean.mjs` | After packing, check dependency allowlists, archive checksums and native executable integrity |
| `npm test` | SDK builds, streaming boundaries, authorization, storage adapters and encrypted HLS |
| `npm run check-media` | Decoded frames, audio metadata and compression |
| `npm run check-pack` | Installed archive integrity, native tool discovery and module imports |
| `npm run eval` | Loopback upload, encoding and retrieval timings |
| `npm run browser` | Chrome playback, session renewal and seeking |
| `npm run check-abr` / `npm run check-congestion` | Quality changes, stalls, browser frame drops and SSIM |

See [security controls and vulnerability reporting](SECURITY.md). Cloud signing tests use simulated transports. A live deployment requires separate account and origin checks.

## License

[MIT](LICENSE) covers SlimFlux source code. Third-party tools retain their own licenses. The separately installed [FFmpeg and ffprobe builds](https://github.com/seansongx/ffmpeg-npm) are GPL-3.0-or-later. Review the [FFmpeg license information](https://ffmpeg.org/legal.html) before distributing binaries or Docker images.
