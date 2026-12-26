# Background video processing

Use this deployment when encoding should outlive an upload request or when you need bounded concurrency. A direct local encode can keep using processVideo. The npm server package includes the queue adapter. Redis and the worker entry point run as separate Node.js processes. No installation script launches services.

## Run a local worker

From a built workspace with a reachable Redis instance (`appendonly yes` and `maxmemory-policy noeviction` recommended):

```sh
MEDIA_ROOT=./.vod-worker REDIS_HOST=127.0.0.1 node deploy/worker.mjs
MEDIA_ROOT=./.vod-worker REDIS_HOST=127.0.0.1 node deploy/jobs.mjs smoke
MEDIA_ROOT=./.vod-worker REDIS_HOST=127.0.0.1 node deploy/jobs.mjs load
```

The smoke command creates a synthetic MP4, submits the same UUID twice, checks the encrypted output and the retained completion record, then verifies the shared load cache expires. Keep `$MEDIA_ROOT` private on a filesystem supporting atomic same-volume directory renames.

## Submit a file

### Return the asset UUID before encoding

Use [receiveAndQueue](upload.mjs) with the bundled worker. Create a private `$MEDIA_ROOT/input` directory on the same filesystem for the API and worker. Allocate a lowercase UUID and persist its owner before intake. Accept a raw binary body with a known total size. The helper persists up to 4 MiB at a time, publishes the UUID-named source at EOF, and returns after BullMQ acknowledges the job.

```js
import { receiveAndQueue } from './deploy/upload.mjs'

// Inside the authenticated POST handler, after binding assetId to the caller.
const receipt = await receiveAndQueue({
  root: inputDir, // The worker's private $MEDIA_ROOT/input directory
  assetId,
  body: requestBody, // AsyncIterable<Uint8Array>, e.g. a Node HTTP request
  totalBytes, // Full source length
  signal,
  enqueue: videos.enqueue,
  onUploadProgress({ receivedBytes, totalBytes }) {
    recordUploadProgress(assetId, receivedBytes, totalBytes)
  }
})
return Response.json(receipt, {
  status: 202,
  headers: { 'Cache-Control': 'private, no-store' }
})
```

For the browser upload bar, use `XMLHttpRequest.upload` progress with the raw file and display bytes sent while the POST is open. A 202 marks the transfer as accepted. For a separate processing bar, poll your authenticated status route using the returned UUID. The route reads `videos.status(assetId)` and returns its `state` and `progress` with `Cache-Control: private, no-store`. Display the manifest only when the job is `completed`. A failed job should end polling and show a processing error.

```js
// Inside the authenticated GET handler, after checking access to assetId.
const job = await videos.status(assetId)
return Response.json(job && {
  assetId: job.assetId,
  state: job.state,
  processingPercent: job.progress,
  manifest: job.result?.manifest
}, {
  status: job ? 200 : 404,
  headers: { 'Cache-Control': 'private, no-store' }
})
```

After interruption, fetch the durable offset with `uploadStatus(inputDir, assetId)` and send only the remaining bytes. Pass that offset and the original `totalBytes` to `receiveAndQueue`. When the client supplies `expectedSha512`, the SDK checks the source before marking it received. For a completed source with a failed or ambiguous Redis acknowledgement, call `enqueueReceivedUpload({ root: inputDir, assetId, enqueue: videos.enqueue })` after checking ownership. BullMQ deduplicates the job while its ID is retained. Keep the source available for worker retries and apply your retention policy after processing finishes.

### Submit a staged file from the CLI

Set `SLIMFLUX_STALLED_INTERVAL_MS` to change how frequently workers check stalled jobs (default `30000`, range `1000–3600000` ms). Set `SLIMFLUX_LOCK_DURATION_MS` (`5000–3600000`, default `30000`) and `SLIMFLUX_MAX_STALLED_COUNT` (`1–10`, default `2`) to tune BullMQ lock renewal and recovery across failovers, and `SLIMFLUX_QUEUE` to isolate queues on a shared Redis instance. Use matching settings across workers sharing a queue. Keep publication idempotent because stalled work can run again.

For high availability across worker hosts, set `REDIS_SENTINELS` (comma-separated `host:port` or `[ipv6]:port`), `REDIS_MASTER_NAME`, optional `REDIS_SENTINEL_PASSWORD` (defaults to `REDIS_PASSWORD`), and `REDIS_TLS=true` when using TLS on both `deploy/worker.mjs` and `deploy/jobs.mjs`. The local failover test uses separate Redis processes on a single machine. Production deployments need independent failure domains and durable storage.

Stage a validated MP4 under `$MEDIA_ROOT/input/<asset-uuid>.mp4`. Complete the copy before enqueueing:

```sh
cp ./clip.mp4 "$MEDIA_ROOT/input/0c262f07-24e2-4725-8347-83776e7e2d8a.mp4"
node deploy/jobs.mjs enqueue 0c262f07-24e2-4725-8347-83776e7e2d8a
node deploy/jobs.mjs status 0c262f07-24e2-4725-8347-83776e7e2d8a
```

Use a new UUID for different content. Each job writes to a unique staging directory and publishes the directory with a same-filesystem rename. A retry after publication reads result.json. The worker reports progress at probe, each finished rendition and completion. Set `WORKER_CONCURRENCY` before starting the worker. Start at one for a small CPU allocation.

Output lives under `$MEDIA_ROOT/output/{assetId}` (defaults to `/data/output/{assetId}`). Map `/{assetId}/master.m3u8` and variant requests to its `media/` subtree after viewer authorization. Serve `/keys/{assetId}/{keyId}` through the authenticated key handler only. The reference worker stores a mode-0600 key file alongside `result.json` outside `media/`. Never serve `MEDIA_ROOT` or the entire output directory. For production use a private key vault, authenticated Redis with TLS, storage quotas and cleanup for abandoned staging directories. Multiple machines need shared storage or a custom processor. Configure temporary disk or memory for the largest job.

On a shared host, the bundled worker runs at low CPU priority with one FFmpeg thread per codec by default. `SLIMFLUX_FFMPEG_THREADS` accepts 1–32. Keep `WORKER_CONCURRENCY=1` and `SLIMFLUX_BATCH_SIZE=1` when serving playback from the same machine. CPU priority does not reserve CPU, disk I/O or network bandwidth. For hard isolation, deploy the worker on a dedicated host or enforce CPU and I/O limits on its service. Serve the gateway from a separate process or host with read-only access to published media.

## npm integration

For private reads, mount the worker output directory read-only in the application and use [localPlayback](../packages/auth/README.md) from `@slimflux/video-auth/local`. Run `node tests/worker-private.mjs <output-dir> <asset-uuid>` from a built workspace with access to that directory. The script uses its own temporary viewer identity, checks anonymous and revoked requests and decrypts each segment without starting an HTTP listener. It expects the worker's default relative key URLs.

For Alpha.3, install `bullmq@^6.9.0` and `ioredis@5.11.1`. Connect the producer to the same Redis instance and queue as the worker (matching `REDIS_HOST` / `REDIS_SENTINELS`).

```js
import { createVideoQueue } from '@slimflux/video-server/queue'
const videos = createVideoQueue({
  connection: { host: process.env.REDIS_HOST, maxRetriesPerRequest: 1 }
})
videos.queue.on('error', error => console.error(error.message))
await videos.enqueue(assetId)
const state = await videos.status(assetId)
const counts = await videos.load()
// At application shutdown
await videos.close()
```

The calling API owns upload authorization, file completion, UUID ownership and the HTTP response. Return the asset ID after enqueueing. Poll status for state, progress, attempts and the completed manifest. The load snapshot contains waiting, active, delayed, completed and failed counts. Redis shares it for one second. Use load(true) to refresh immediately. Do not use load snapshots for admission control.

Jobs use three attempts with exponential backoff starting at two seconds. Redis retains completed results up to 1,000 jobs or one day and failed jobs up to 500 or seven days, with lazy cleanup. Duplicate job IDs are suppressed while retained. A failed retained job requires explicit retry through BullMQ. Redis stores job metadata. Media, credentials and AES key bytes stay outside job data. Avoid putting secrets in processor errors.

Custom processors use createVideoWorker(config, async ({assetId}, progress, signal) => ...). Return manifest, heights and optionally keyId. Register error handlers and await worker.close() for graceful shutdown. Ensure custom processors are idempotent. The included deploy/worker.mjs demonstrates the interface.

## Playback signals

```js
import { mount } from '@slimflux/video-playback'
const player = await mount(video, {
  refresh,
  onBuffer({ state, position, bufferedSeconds, waitMs, droppedFrames }) {
    console.log({ state, position, bufferedSeconds, waitMs, droppedFrames })
  }
})
```

Wait times use the browser clock. The callback reports playing on initial playback and recovery. Startup and buffering events require a browser waiting event. Recovery carries elapsed milliseconds. Dropped frames are cumulative browser counters. No telemetry is sent automatically.

## Shared volume admission

Configure all participating workers with the same SLIMFLUX_VOLUME identifier and SLIMFLUX_VOLUME_BYTES budget. Set SLIMFLUX_JOB_BYTES to a conservative per-job scratch and staged output estimate. Omit all three for existing behavior. Use positive integer bytes and a unique volume identifier for each filesystem. Workers on unrelated disks should use distinct identifiers. This feature uses the existing BullMQ connection and the output volume for scratch data.

The atomic Redis check counts live leased claims and checks physical free space. It deliberately errs toward rejecting work when space is tight. Claims use `SLIMFLUX_VOLUME_LEASE_MS` (`1000–3600000` ms, default `60000`) and renew automatically via a background heartbeat every third of the lease; if a worker is `SIGKILL`'d, its claim expires automatically once its lease lapses, and a running worker aborts FFmpeg via `AbortSignal` if its lease is authoritatively lost. Use durable, noeviction Redis and clean orphaned `.processing-*` staging directories separately if needed. Reservations provide admission control only. Enforce filesystem quotas separately. Upload ingress, external writers and retained outputs need independent capacity planning.

The worker defaults to libx264. Set SLIMFLUX_ENCODER=h264_qsv only on tested Quick Sync hosts with device access. In this mode the worker omits CRF.
