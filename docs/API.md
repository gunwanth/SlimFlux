# SlimFlux package and request map

The private root package orchestrates workspaces. Each workspace manifest lists its public entry points. Running the workspace build loads the shared tsup configuration, cleans dist and builds the matching src files. Every export maps import to .js with .d.ts and require to .cjs with .d.cts. Each package allows dist through files and sets publishConfig.access to public. npm includes package.json and README.md automatically. These settings do not publish a package.

Both processVideo and processUpload accept an existing private stagingRoot for temporary output and uploadConcurrency from 1 to 8. Azure, R2 and S3 adapters and stores advertising `parallelWrites: true` default to three writes with a 120000 ms deadline per object. Other stores default to serial writes without a deadline. Set `storageTimeoutMs` to override the deadline. A store must honor the AbortSignal to interrupt a stalled write. The deadline excludes signing, key persistence outside the write, commit and cleanup. The store must support simultaneous puts for different names when concurrency exceeds one. Keep stagingRoot absolute. The server exports Job and UploadJob as types. A custom readMedia receives the request AbortSignal as its third argument. Session cookies are asset-specific. Legacy vod cookies remain readable when no matching asset cookie exists.

## Entry points

| Import or require path | Runtime API | Dependencies and calls |
| --- | --- | --- |
| @slimflux/video-server | mediaTools, doctor, probe, ladder, local, contentType, processVideo, processUpload, appendUpload, uploadStatus, DEFAULT_MAX_BYTES | npm-resolved FFmpeg and ffprobe processes, filesystem or supplied Storage.put |
| @slimflux/video-server/queue | createVideoQueue, createVideoWorker | Optional BullMQ peer. Redis-backed UUID jobs, progress, status, result retention and cached load counts. See [worker deployment](../deploy/README.md). |
| @slimflux/video-server/azure | azure(containerClient) | Uses one conditional upload with a transport checksum through 2 MiB. For larger objects, lists uncommitted blocks, stages missing blocks (2 MiB minimum target, larger when needed for the block count), commits then checks length. |
| @slimflux/video-server/s3 | s3(client,bucket), r2(account,bucket,credentials) | @aws-sdk/client-s3. PutObject up to 8 MiB, otherwise multipart create, upload, complete or abort on failure. R2 uses the S3-compatible endpoint. |
| @slimflux/video-auth | assetId, isUuid, sessions | Web Crypto. issue, verify and keyResponse use supplied secret, clock and application key lookup. |
| @slimflux/video-auth/local | localPlayback | Private Node gateway for the worker output tree. Checks the asset and key pair in result.json. |
| @slimflux/video-auth/azure | azureOrigin, azurePlayback | Signs a read-only SAS for an individual blob. The playback handler validates viewer access before signing and proxies the response. |
| @slimflux/video-auth/aws | s3Origin, cloudFront | Presigns GetObject or creates asset-scoped viewer cookies. S3 uses the S3 client and request presigner. CloudFront loads its own signer on first use. |
| @slimflux/video-auth/redis | redisRateLimit | Optional distributed request guard. The application supplies the Redis connection. |
| @slimflux/video-auth/edge | mediaPath, authorizeMedia, privatePlayback, signedPlayback, rateLimit | Checks the session and UUID before fetching media. signedPlayback keeps object signatures server-side. See [provider and shell integration](INTEGRATION.md). |
| @slimflux/video-playback | mount | Browser video element. Calls refresh initially and at 75% of remaining TTL. Uses hls.js with credentials or native HLS. Returns levels, quality and destroy. |

## Storage

See [deployment checks and options](EVALS.md) for batchSize, diskHeadroom, bufferSeconds, key wrapping, Redis quotas and transactional storage. The optional Storage.begin(assetId) returns a scoped store, commit and cleanup. The pipeline calls commit after the master write and cleanup after either outcome.

Playback's optional onBuffer callback receives state, position, bufferedSeconds, waitMs and droppedFrames. It emits local events to your JavaScript handler. Keep Redis credentials on the server. Playback events do not enqueue transcodes.

```ts
import { local, processVideo, type Storage } from '@slimflux/video-server'
import { azure } from '@slimflux/video-server/azure'
import { s3, r2 } from '@slimflux/video-server/s3'

// Choose one adapter and import only that adapter in your application.
const storage: Storage = local('./private-media')
// azure(containerClient)
// s3(s3Client, bucketName)
// r2(accountId, bucketName, credentials)
await processVideo({input:'clip.mp4', storage})
```

CommonJS example

```js
const { processVideo, local } = require('@slimflux/video-server')
const { sessions } = require('@slimflux/video-auth')
```

A custom adapter implements `put(key, localFile, contentType, signal?) => Promise<void>`. Keys are relative, slash-separated and scoped to a UUID. Media and variant playlists are written first, the encryption key is saved through the application's separate hook, then the master is published. The storage API has no HTTP ingest or read server.

## Demo routes and HLS hierarchy

The SDK does not register application routes. The following HTTP contract is implemented in examples/local.mjs. The Worker example handles media only.

| Method and path | Behavior |
| --- | --- |
| GET /, /player.js, /hls.js | Local UI and modules |
| POST /session | Single-asset loopback alias for POST /session/{asset}. The demo requires a random bearer credential from the private link and sets an HttpOnly cookie named `vod-<asset UUID>`. |
| GET /{asset}/master.m3u8 | Lists relative {height}/index.m3u8 variants |
| GET /{asset}/{height}/index.m3u8 | References init.mp4, segN.m4s and an optional key URI |
| GET /{asset}/{height}/init.mp4 | Initialization data, video/mp4 |
| GET /{asset}/{height}/segN.m4s | Fragment, video/iso.segment |
| GET /keys/{asset}/{keyId} | Authorized 16-byte AES key, private and no-store |

Media and key reads need a current viewer cookie bound to the asset. Wrong methods return 405 in the demo. Both playlist types use application/vnd.apple.mpegurl. The evaluation script separately exposes temporary loopback PUT /upload-{height}.mp4 and GET object paths with a per-run authorization header. These are test fixtures.

## Encoder and metadata

For adaptive playback, point the player at the master playlist. A direct MP4 URL has a single quality. The encoder caps the ladder at the source dimensions and 1080p. The ladder's kbps field is a video encoder rate limit. The master advertises BANDWIDTH and AVERAGE-BANDWIDTH in bits per second measured from the final muxed media fragments, including encryption padding when enabled. Peak uses contiguous segments covering half to one and a half target durations. The player starts in Auto. Use quality(index) for a fixed level or quality(-1) to return to Auto.

The video path scales to even dimensions, normalizes to 30 fps with output CFR, by default encodes H.264 using libx264 veryfast, CRF 24 and per-level rate limits, and forces a keyframe every four seconds. For very short clips where FFmpeg rounds the playlist target to zero, SlimFlux sets EXT-X-TARGETDURATION to one second and preserves each exact EXTINF duration. This applies to clear and encrypted renditions. Inputs at other frame rates can gain or lose frames by design. Test duration and alignment on variable-rate footage. Audio uses the first stream and AAC at a target of 96 kbps, preserving mono or using stereo. Three-letter language codes are copied explicitly. Additional audio tracks are reported by probe but are not packaged.

probe reads container, stream and track metadata. The optional frameCount is reported only when present in the header. check-media counts decoded frames separately and measures audio sample duration, peak and mean levels. These measurements do not identify voices or rate speech intelligibility. Test clips use synthetic speech and tone. The benchmark measures storage bytes across all variants including playlists and initialization data. File size alone cannot establish visual quality.

## Optional acceleration and edge delivery

Set `encoder: "h264_qsv"` on processVideo or processUpload for Intel Quick Sync. Omit crf. This path targets the ladder bitrate with NV12 input and forced IDR frames. The reported compression.crf is null, including in queue results. The software default still reports a number. An unavailable device fails the job. Test the target host before selecting QSV.

signedPlayback and azurePlayback accept an optional SignedPolicy.segments(object, load) callback. It runs for authorized `.m4s` fragments and `/init.mp4` initialization segments. The default calls the origin each time. An edge implementation can return an existing Response or await load() on a miss. Use a dedicated private cache per origin and tenant, immutable UUIDs, finite TTLs, byte limits and explicit eviction. Store only successful fragment and initialization responses. Keep signatures, cookies, keys, playlists, partial responses and errors outside the cache. Return a fresh Response per read. The outer handler retains private, no-store for the viewer. Deploy the handler at the edge to move delivery off the application host.

redisRateLimit requires a command adapter supporting EVALSHA and EVAL. Each replica calculates script IDs locally and reuses them. Only a Redis NOSCRIPT reply triggers loading through EVAL. Other admission errors return 503. An ambiguous completion retains its reservation until expiry.
