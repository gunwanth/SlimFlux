# @slimflux/video-server

**0.1.0-alpha.3** · Encode a file or raw stream as adaptive HLS. Run the Node worker with private writable storage.

[Inputs](#choose-an-input) · [Encoding](#encoding-and-limits) · [Storage](#storage-adapters) · [Encryption](#encrypt-private-video) · [Queue](#background-jobs)

## Recovery and encoding options

Run `await recoverUploads(root, { exclusiveStartup: true })` once before accepting writers on a private resumable directory. `scheduleCleanup(root, 60000, 86400000, console.error)` skips busy locks and returns a stop function. Use `requireAtomic: true` for transactional adapters. Jobs accept `preset` (`quality`, `balanced`, `compact`), `hardwareAcceleration: "auto"`, `resources.threads`, `resources.maxBatchPixels` and `onProgress`.

The memory budget below is a scheduling estimate shared within the Node process. Keep it consistent across jobs. The default 100 GiB limit is a policy ceiling. Full-size physical recovery remains unverified. Install the provider peers in the adapter table before importing the Azure or queue subpaths.

## Install and encode

```sh
npm install --include=optional @slimflux/video-server
```

**Node.js 22+** with child processes, ESM, CommonJS and TypeScript declarations. Keep native packages external to bundlers. Use a Node runtime for Next.js workers.

Save as `encode.mjs` and run `node encode.mjs source.mp4` with your own video.

```js
import { doctor, local, processVideo } from '@slimflux/video-server'

const input = process.argv[2]
if (!input) throw new Error('Pass a video file path')
await doctor()
const result = await processVideo({
  input,
  storage: local('./private'),
  requireAtomic: true,
  resources: { threads: 2, memoryBudgetMiB: 768 },
  onProgress: ({ stage, percent }) => console.log(stage, percent)
})

console.log(result.assetId, result.manifest)
console.table(result.levels)
console.log(result.compression)
```

Save `result.assetId`. `result.manifest` is the object key `<assetId>/master.m3u8` under `./private`. Serve it with [video-auth/local](https://www.npmjs.com/package/@slimflux/video-auth) using the same root and `layout: 'direct'`. Keep it outside the public web root.

## Entry points

| Import | Exports | Extra requirements |
| --- | --- | --- |
| `@slimflux/video-server` | `processVideo`, `processUpload`, `appendUpload`, `uploadStatus`, `local`, `contentType`, `probe`, `ladder`, `doctor`, `mediaTools`, `DEFAULT_MAX_BYTES` | Local disk and executable FFmpeg tools for processing |
| `@slimflux/video-server/azure` | `azure` | `@azure/storage-blob@^12.34.0` and a writable container |
| `@slimflux/video-server/s3` | `s3`, `r2` | `@aws-sdk/client-s3@^3.1191.0` and bucket credentials |
| `@slimflux/video-server/queue` | `createVideoQueue`, `createVideoWorker` | Requires `bullmq@^6.9.0`, `ioredis@5.11.1` for the default driver, and a reachable Redis instance. |

CommonJS example `const { probe } = require('@slimflux/video-server')`. Root types include `Job`, `UploadJob`, `ProcessResult`, `MediaMetadata`, `Storage`, `Tools`, `Encryption`. Queue types include `QueueConfig`, `VideoTask`, `VideoResult`, `Processor`.

## Choose an input

Use `processVideo` for local files. For uploads, authorize first. Pass the raw file stream (extract it from multipart), its optional byte length and an optional `AbortSignal` to `processUpload`. This handler accepts a Node HTTP request.

`processUpload` returns after publication. For an HTTP 202 with the asset UUID as soon as intake and enqueue complete, use the [background upload integration](https://github.com/gunwanth/SlimFlux/blob/main/deploy/README.md#return-the-asset-uuid-before-encoding). It keeps transfer progress and worker progress separate.

```js
import { local, processUpload } from '@slimflux/video-server'

export function ingest(req, signal) {
  const length = req.headers['content-length']
  return processUpload({
    body: req,
    contentLength: length === undefined ? undefined : Number(length),
    diskHeadroom: 2 * 1024 ** 3,
    storage: local('./private'),
    signal
  })
}
```

Create `./incoming` privately on a filesystem supporting hard links. For resumable uploads, bind each lowercase UUID to its owner. Send sequential chunks of 1 byte to 16 MiB. After a disconnect, resume from `(await uploadStatus(root, assetId))?.offset ?? 0`. Check `complete` before retrying the last chunk.

```js
import { appendUpload, local, processVideo } from '@slimflux/video-server'

export async function acceptChunk(assetId, offset, total, chunk) {
  const part = await appendUpload({ root: './incoming', assetId, offset, total, chunk })
  if (!part.input) return { offset: part.offset }
  const video = await processVideo({
    input: part.input, assetId, storage: local('./private')
  })
  return { offset: part.offset, manifest: video.manifest }
}
```

Remove the staged input after successful processing. Keep local paths private.

## Encoding and limits

`const meta = await probe(input)` returns duration, `video.fps`, `audioTracks` and more. Preview renditions with `ladder(meta.width, meta.height)`.

Targets are 240p, 360p, 480p, 720p and 1080p, capped by the source and 1920×1080. Negative `compression.savedPercent` means the combined output exceeds the input.

| Option | Default | Guidance |
| --- | --- | --- |
| `limits.maxBytes` | 100 GiB | Source limit. Also configure proxy limits, staging space and output capacity. |
| `limits.maxSeconds` / `limits.maxPixels` | 21,600 / 35,389,440 | Maximum duration and pixels per input frame |
| `encoder` / `crf` | `libx264` / 24 | CRF 18–32. Lower values favor quality. For Intel Quick Sync select `h264_qsv` and omit `crf`. |
| `batchSize` | auto | 1–5 renditions per decode. CPU and estimated memory guide automatic batching. Set `resources.memoryBudgetMiB` consistently across jobs in a process. |
| `uploadConcurrency` | 3 for parallel stores, otherwise 1 | 1–8 concurrent object writes |
| `storageTimeoutMs` | 120000 for parallel stores, otherwise unset | Per-write cancellation deadline. Adapters must honor the signal. |
| `stagingRoot` | OS temp directory | Use an existing writable private directory. Reserve extra free bytes with `diskHeadroom` for uploads. |

`doctor()` checks the binaries. `mediaTools()` resolves explicit `ffmpeg` and `ffprobe` paths first, then `FFMPEG_PATH` and `FFPROBE_PATH`, then packaged tools. Install optional dependencies for the target OS and CPU. Run FFmpeg with limited permissions.

## Storage adapters

Pass one adapter as `storage`. Install only its listed peer. Keep credentials server-side.

```js
import { azure } from '@slimflux/video-server/azure'
import { s3, r2 } from '@slimflux/video-server/s3'

export const blobStore = containerClient => azure(containerClient, { blockConcurrency: 2 })
export const bucketStore = (s3Client, bucket) => s3(s3Client, bucket)
export const cloudflareStore = (accountId, bucket, credentials) => r2(accountId, bucket, credentials)
```

`azure` takes a `ContainerClient`. `s3` takes an `S3Client`. `r2` takes a 32-character lowercase hexadecimal account ID and `{ accessKeyId, secretAccessKey }`. For another backend, implement async `Storage.put(key, file, type, signal)`. Copy the temporary file before resolving. Optional `begin(asset)` returns `{ store, commit, cleanup }` for staged publication. Plan cleanup of partial writes if your adapter lacks transactions.

## Encrypt private video

The default is clear HLS. For AES-128, pass an `encryption` object to the job. Your key store must persist the 16-byte key separately from the media, indexed by both asset and key ID.

```js
export function encryption(keyStore) {
  return {
    save: (asset, keyId, key) => keyStore.put(asset, keyId, Buffer.from(key)),
    uri: (asset, keyId) => '/keys/' + asset + '/' + keyId
  }
}
```

Use `processVideo({ input, storage, encryption: encryption(keyStore) })`. On the auth side supply `readKey(asset, keyId, viewer)`. Always authorize key requests. Never embed the key in a URL.

## Background jobs

Use the same Redis configuration and queue name on both sides. Inject `resolveInput(assetId)` and shared storage.

```js
import { createVideoQueue, createVideoWorker } from '@slimflux/video-server/queue'
import { processVideo } from '@slimflux/video-server'

export function start(connection, resolveInput, storage) {
  const jobs = createVideoQueue({ connection })
  const worker = createVideoWorker({ connection }, async ({ assetId }, progress, signal) => {
    const input = await resolveInput(assetId)
    const result = await processVideo({ assetId, input, storage, signal })
    return { manifest: result.manifest, heights: result.levels.map(l => l.height) }
  })
  return { jobs, worker }
}
```

Use `await jobs.enqueue(assetId)`, `await jobs.status(assetId)` and `await jobs.load()`. Only the UUID is queued. Check for committed output before retries. Shut down with `await worker.close()` and `await jobs.close()`.

[API reference](https://github.com/gunwanth/SlimFlux/blob/main/docs/API.md) · [Storage](https://github.com/gunwanth/SlimFlux/blob/main/docs/STORAGE.md) · [Browser player](https://www.npmjs.com/package/@slimflux/video-playback)

SlimFlux is MIT licensed. The packaged [@seankit FFmpeg and FFprobe binaries](https://github.com/seansongx/ffmpeg-npm) are version 9.0.2, GPL-3.0-or-later.
