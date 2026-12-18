# Background video processing

Use this deployment when encoding should outlive an upload request or when you need bounded concurrency. A direct local encode can keep using processVideo. The npm server package includes the queue adapter. Docker, Redis and the worker entry point are deployed separately. No installation script launches services.

## Run the isolated example

From the workspace root with Docker Desktop or Docker Engine and Compose:

```sh
docker compose up --build -d
docker compose exec worker node deploy/jobs.mjs smoke
docker compose exec worker node deploy/jobs.mjs load
docker compose logs worker
docker compose down
```

The smoke command creates a synthetic MP4, submits the same UUID twice, checks the encrypted output and the retained completion record, then verifies the shared load cache expires. The stack has no host ports. Redis uses AOF persistence and noeviction on a dedicated internal network. The Linux worker runs as the node user with a read-only root filesystem, writable temporary space and a named media volume. The volumes persist after shutdown.

## Submit a file

Set `SLIMFLUX_STALLED_INTERVAL_MS` to change how frequently workers check stalled jobs (default `30000`, range `1000–3600000` ms). Set `SLIMFLUX_LOCK_DURATION_MS` (`5000–3600000`, default `30000`) and `SLIMFLUX_MAX_STALLED_COUNT` (`1–10`, default `2`) to tune BullMQ lock renewal and recovery across failovers, and `SLIMFLUX_QUEUE` to isolate queues on a shared Redis instance. Use matching settings across workers sharing a queue. Keep publication idempotent because stalled work can run again.

The Compose example runs one Redis instance. For high availability across worker hosts, set `REDIS_SENTINELS` (comma-separated `host:port` or `[ipv6]:port`), `REDIS_MASTER_NAME`, optional `REDIS_SENTINEL_PASSWORD` (defaults to `REDIS_PASSWORD`), and `REDIS_TLS=true` when using TLS on both `deploy/worker.mjs` and `deploy/jobs.mjs`. The local failover test uses separate Redis processes on a single machine. Production deployments need independent failure domains and durable storage.

Stage a validated MP4 on the shared volume under an immutable lowercase UUID. Complete the copy before enqueueing. For an existing running example:

```sh
docker compose cp ./clip.mp4 worker:/data/input/0c262f07-24e2-4725-8347-83776e7e2d8a.mp4
docker compose exec worker node deploy/jobs.mjs enqueue 0c262f07-24e2-4725-8347-83776e7e2d8a
docker compose exec worker node deploy/jobs.mjs status 0c262f07-24e2-4725-8347-83776e7e2d8a
```

Use a new UUID for different content. Each job writes to a unique staging directory and publishes the directory with a same-filesystem rename. A retry after publication reads result.json. The worker reports progress at probe, each finished rendition and completion. Set WORKER_CONCURRENCY before starting Compose. Start at one for a small CPU allocation.

Output lives under /data/output/{assetId}. Map /{assetId}/master.m3u8 and variant requests to its media/ subtree after viewer authorization. Serve /keys/{assetId}/{keyId} through the authenticated key handler only. The reference worker stores a mode-0600 key file alongside result.json outside media/. Never serve /data or the entire output directory. For production use a private key vault, authenticated Redis with TLS, storage quotas and cleanup for abandoned staging directories. Multiple machines need shared storage or a custom processor. Configure temporary disk or memory for the largest job. This example uses tmpfs for FFmpeg scratch space.

## npm integration

For private reads, mount the worker output directory read-only in the application and use [localPlayback](../packages/auth/README.md) from `@slimflux/video-auth/local`. Run `node tests/worker-private.mjs /data/output <asset-uuid>` from a built workspace with access to that directory. The script uses its own temporary viewer identity, checks anonymous and revoked requests and decrypts each segment without starting an HTTP listener. It expects the worker's default relative key URLs.

Install the server tarball and `bullmq@^5.81.6` in your server application. Connect the producer to the same Redis instance and queue as the worker. Inside the example network use REDIS_HOST=redis.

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

The worker defaults to libx264. Set SLIMFLUX_ENCODER=h264_qsv only on tested Quick Sync hosts with device access. In this mode the worker omits CRF. A Docker image alone does not provide device access.
