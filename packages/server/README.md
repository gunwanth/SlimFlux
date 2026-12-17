# @slimflux/video-server

Both probe and processVideo accept `limits: { maxBytes, maxSeconds, maxPixels }`. Defaults are 32 GiB, six hours and 8192 × 4320 pixels per source frame. File size is checked before probing. Duration and frame area are checked before transcoding. Set lower limits for public uploads and enforce streaming body caps at ingress. Keep worker CPU, memory and disk quotas because source metadata alone cannot bound decoding cost. Queue and S3 peers load on first use.

Turn a local video into a master playlist and aligned fragmented MP4 renditions. Use this package in a Node.js server or a worker. [Workspace setup](https://github.com/gunwanth/SlimFlux#quick-start) · [API reference](https://github.com/gunwanth/SlimFlux/blob/main/API.md)

## Runtime and installation

For background encoding install bullmq 5.81.6 or a compatible v5 release, then import createVideoQueue and createVideoWorker from @slimflux/video-server/queue. Use enqueue(assetId) after staging the MP4, status(assetId) for job progress, load() for counts cached in Redis for one second, load(true) to refresh, and close() on shutdown. Workers receive the UUID, a progress callback and an optional cancellation signal. Run the worker separately from your HTTP process.

Node 22+ ESM and CommonJS. A normal npm install pulls matching FFmpeg and ffprobe 9.0.2 binaries using @seankit/ffmpeg and @seankit/ffprobe. No postinstall script or global PATH changes are needed. Keep npm optional dependencies enabled. Supported targets are Windows x64, macOS and Linux x64/arm64, and Windows ARM64 with x64 emulation. The [binary distributor](https://github.com/seansongx/ffmpeg-npm) lists GPL-3.0-or-later builds and source information.

Use mediaTools() to inspect resolved paths and await doctor() to check installed versions and codecs. Explicit ffmpeg/ffprobe options take priority over FFMPEG_PATH and FFPROBE_PATH, then npm binaries, then PATH. For unsupported systems or restricted deployments, provide compatible executables with libx264, AAC, -fps_mode and fMP4 HLS. Install dependencies on the target OS and keep the native packages external to application bundlers.

## Inspect and encode

Use `await probe(file)` for video codec, pixel format, frame rates and optional frame count, plus audioTracks with channel layout, sample rate, codec and language. Track durations come from ffprobe metadata and can be incomplete on fragmented files. The encoder selects the first audio stream, retains mono and downmixes surround to stereo. Silent input stays silent.

```js
import { processVideo, local, doctor } from '@slimflux/video-server'
await doctor()
const result = await processVideo({input:'source.mp4',storage:local('./private')})
console.log(result.manifest)
```

## Protect the output

The example above produces clear HLS. Use a fresh UUID per job. Supply encryption.save(asset,keyId,key) and encryption.uri(asset,keyId) together for AES-128. Store keys outside the media origin. The master is uploaded last. Clean incomplete prefixes on failures. Restrict inputs to trusted local files or isolate FFmpeg in a worker.

## Storage adapters

Optional imports include azure(containerClient) from @slimflux/video-server/azure with @azure/storage-blob and s3(client,bucket) or r2(account,bucket,credentials) from @slimflux/video-server/s3 with @aws-sdk/client-s3. Cloud integrations are experimental.
