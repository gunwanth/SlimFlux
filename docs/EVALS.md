# Evaluating SlimFlux

Build once with `npm ci --ignore-scripts --include=optional` and `npm run packages` on Node.js 22+. Run the commands from the repository root. Tests use disposable inputs. Keep raw reports under the ignored `results/` directory. Run benchmarks individually on an idle host when comparing releases.

## Local checks

| Command | What it verifies | Evidence |
| --- | --- | --- |
| `node scripts/cycles.mjs` | Static module cycles in the three SDKs, internal manifest dependencies and both declaration formats | JSON on stdout, nonzero exit on a cycle or missing module. Save as `results/cycles.json` for the report. |
| `node --test tests/production.test.mjs` | Competing uploads and publishers, stale offsets, journal recovery, key recovery, guard outage and alerts | TAP output |
| `node evals/resume.mjs 1` | Write a complete 1 GiB binary file through the SDK, recover offsets, hash the file on disk and clean up | `resume-1.json` |
| `node evals/resume.mjs 100 /private/staging` | Attempt complete SDK staging on an existing volume. Exit 2 means insufficient free space. Allow 102 GiB or more. | `resume-100.json` |
| `node evals/transfer.mjs 100` | Send 100 GiB over loopback TCP, compare sender and receiver hashes and sync each 256 MiB disk window before reuse. This writes 100 GiB cumulatively. | `transfer-100.json` |
| `node evals/stress.mjs` | Replay eight offsets, fail the third storage write, check 10,000 denial attempts, compare FFmpeg batch sizes 1 and 4 and sign 903 Azure reads offline | `stress.json` |
| `npm run eval` | Upload, encode, encrypt, retrieve, decrypt and count frames at 360p, 720p and 1080p | `eval.json` |
| `node tests/congestion.mjs --matrix` | Chrome at 10 Mbps, then 700 or 300 Kbps, with 4 or 12 seconds of target buffer. Uses a generated 44-second 720p source. | `buffers.json` |
| `npm run check-congestion` | Chrome with the SDK default and a 56-second 1080p source. Counts decoded frames and measures SSIM. | `congestion.json` |
| `npm run check-pack` | Install the three archives in clean consumers, validate package integrity, tool resolution and ten public imports | Console output |

The transfer and resume tests use synthetic binary data. Only the video evaluations test codecs. Buffer targets can differ from the seconds available when throttling starts. Compare the first request for lower quality with the first rendered lower frame. The player can keep showing buffered HD after the new segment arrives. Browser frame drops, encoder frame counts and buffering time measure different behavior.

Run `node evals/report.mjs` to summarize the latest available files into `results/summary.json`. Each row includes its own measurement time. Missing, capacity-blocked and emulated checks stay distinct. The report combines runs from this workspace and does not certify a release.

## Deploying the changes

### Ingress

Authenticate and bind a server-issued asset UUID to a tenant and immutable file before reading bytes. Reserve tenant capacity across the whole upload. Pass `diskHeadroom` in bytes to `processUpload` or `appendUpload`. The SDK checks free space and concurrent reservations in the current Node process. A resumable request checks remaining bytes on each call and releases its reservation between calls. Streams without declared lengths use incremental checks. Other processes and separate scratch volumes need independent quotas.

```ts
import { appendUpload, uploadStatus } from "@slimflux/video-server";

const state = await uploadStatus(root, assetId);
if (!state?.complete) {
  const result = await appendUpload({
    root, assetId, total, chunk, offset: clientOffset,
    diskHeadroom: 2 * 1024 ** 3,
  });
  if (result.input) await queue.enqueue(assetId);
}
```

Use an existing private directory with hard-link support, also mounted as the worker input directory. Accept at most 16 MiB per chunk. Return only offset and completion information to the client. Reconcile completed files with the queue if enqueueing fails. Reject a stale offset and let the caller read the authoritative state. If a process dies while holding a filesystem lock, stop writers before reconciling its lock, length metadata and partial file. Verify the last acknowledged offset and file checksum before resuming. Apply an expiry policy to abandoned uploads.

### Storage and keys

Local publication writes into a temporary directory and renames the completed asset on the same volume. A failed write cleans its staging directory. For object stores, [publications](../deploy/publication.mjs) wraps the existing SDK storage adapter. Supply a private persistent shared journal root supporting hard links, the underlying adapter and an idempotent discard callback scoped to the exact generated attempt prefix. Wire `publications(...).storage` into encoding. In the authorized read path resolve the logical object through the same journal before signing the physical object. Each asset has a single winning version. Use a new UUID for replacements. Plain cloud adapters still write directly.

Stop all writers before calling `recoverOffline()`. It preserves the active prefix and retries cleanup of uncommitted attempts. The operator must separately reconcile abandoned keys and provider multipart uploads. Validate these operations with least-privilege permissions before deployment.

The [worker](../deploy/worker.mjs) accepts `SLIMFLUX_KEK_FILE`, a mounted file containing exactly 32 random bytes. With it, the worker stores an AES-256-GCM recovery copy bound to the asset and key IDs. Redelivery restores a missing media key, rejects invalid backups and compares existing keys. The private runtime still uses a plaintext 16-byte key file. Keep that volume private. Protect the wrapping key and back up the sealed files independently. A recovery copy on the same volume does not survive volume loss. Plan migration before rotating or enabling the wrapping key on older jobs.

### Redis, workers and monitoring

Use `redisRateLimit` from `@slimflux/video-auth/redis` with a trusted, tenant-scoped client key and a Redis command adapter. Use bounded connection and command timeouts. Keep service credentials on the server. Redis must accept [Lua scripts](https://redis.io/docs/latest/commands/eval/) for the configured key namespace. Pending checks count against the failure limit. A reservation error returns 503. Use different key namespaces for viewer and upload traffic.

Set `SLIMFLUX_EVAL_REDIS_PORT` to a **disposable local Redis** port above 1023. Run `node evals/redis.mjs` for two limiter clients, 1,000 submissions for 100 UUIDs, an injected processor error, worker close and restart, retry and replay checks. The script uses a unique queue and writes `results/redis.json` on success. Remove the disposable instance afterward. An orderly worker restart leaves crash recovery, Redis persistence and failover to be tested separately.

Set `SLIMFLUX_BATCH_SIZE` from 1 to 5 to share FFmpeg input decoding between renditions. Default 1 bounds temporary storage. Profile peak memory, disk and CPU before raising it or worker concurrency. The worker emits JSON for completions, failures, stalled jobs and Redis errors. The last 256 job events supply p95 wait and processing times per worker. Configure `SLIMFLUX_WAIT_ALERT_MS` and `SLIMFLUX_RUN_ALERT_MS` (defaults 60,000 and 900,000). Route records with `alert: true` to your monitoring system. Independent queue-age polling is required to detect an outage with no workers reporting.

### Crash and failover evaluation

Set `SLIMFLUX_REDIS_SERVER` to the absolute path of a trusted Redis 7.2+ server executable supporting Sentinel and WAITAOF. Run `node evals/redis-recovery.mjs` after building. It runs the burst test, starts deployed worker processes, restores an encrypted key, kills a worker with an active job, exhausts a retry budget, restarts a synced primary, promotes a replica, then tests automatic failover using three Sentinels. The script uses randomized passwords, local ports and dedicated temporary data directories. It stops only child processes it launched. Results are in `results/redis.json` and `results/redis-recovery.json`.

For the database-backed browser fixture, run `node evals/database-playback.mjs`. See [free storage](STORAGE.md) for the contract. This test requires Node.js with node:sqlite and a local Chrome installation.

### Private origin checks

Use an existing test asset with the standard UUID/master.m3u8 layout and a dedicated identity. Set `SLIMFLUX_EVAL_BUCKET` and `SLIMFLUX_EVAL_ASSET`. For Azure and R2 also set `SLIMFLUX_EVAL_ACCOUNT`. Run `node evals/live-origin.mjs azure`, `node evals/live-origin.mjs s3` or `node evals/live-origin.mjs r2`. Azure uses the optional `@azure/identity` package in the test environment and [user delegation SAS](https://learn.microsoft.com/en-us/rest/api/storageservices/create-user-delegation-sas). S3 and R2 use the AWS SDK credential chain. Supply an AWS region for S3.

The read-only evaluation requires anonymous denial, signed access, anonymous denial after the signed read, then expired-signature denial. Check `results/live-<provider>.json`. Run separate integration checks for CDN cache hits, revocation, real segment and key requests, write permissions and identity rotation. Never commit provider secrets, signed URLs or raw logs.

## Local infrastructure checks

Use a built workspace and an isolated Redis executable. No cloud account or Docker service is required. Set SLIMFLUX_REDIS_SERVER to its absolute path before running the recovery suite. The suite starts password-protected loopback processes on temporary ports and removes its own instances. Never aim the script-cache flush at a shared service.

| Command | Local result on Windows x64 |
| --- | --- |
| node evals/hardware.mjs | A nine-second synthetic 720p input yielded 240p, 360p, 480p and 720p. Each decoded to 270 frames with keyframes at 0, 120 and 240 and 4/4/1-second segments. x264 took 8.230 s and produced 3,685,466 bytes. QSV took 16.485 s and produced 5,165,044 bytes. Different bitrate controls and host load make this a functional comparison, without a matched-quality speed claim. |
| node evals/redis-recovery.mjs | Redis 8.12.2 handled 501 allowed requests with 1,002 EVALSHA attempts and four EVAL fallbacks across cold start and SCRIPT FLUSH. Two clients contended for eight 1 MiB reservations against an 8 MiB logical budget. Eight of 100 succeeded. Release, duplicate release, mismatch and readmission were checked. The worker used a separate 256 MiB budget. |
| node evals/virtual-cdn.mjs | An injected origin returned a real 59,136-byte AES-128 fragment. A private in-memory fixture served 99 hits across 100 sequential authorized reads with one signature. A blocked subject received 403. An advanced clock forced refetch. Playlists and keys bypassed the cache. |

Generated reports are results/hardware.json, results/redis-recovery.json and results/virtual-cdn.json. The Redis test uses actual local processes on a single host. It does not allocate a physical 100 GiB file, test full-volume exhaustion or guarantee recovery of abandoned claims. The CDN fixture models one origin and one cache namespace. It does not measure Internet latency, real provider authentication or public edge throughput.

## Azure Blob upload without a subscription

From the built workspace, use Node 22.19+ with OpenSSL and the isolated Azurite CLI. On Windows this evaluation defaults to Git for Windows OpenSSL. No Docker, Azure account or npm publishing credentials are needed.

```sh
npm install --prefix results/azurite-tools --ignore-scripts --no-audit --no-fund azurite@3.38.0
node evals/azurite.mjs
```

The evaluation launches a private loopback Blob service with an ephemeral certificate trusted only in the test process. A synthetic six-second MP4 tests committed blocks and a SHA-256 round trip. The same source is streamed through processUpload. The test compares each encrypted HLS package object with the bytes read via azurePlayback and checks decoded frame counts, audio and key access. It checks unsigned, tampered, wrong-object and expired requests, viewer revocation and conditional overwrite protection. The emulator uses basic OAuth with a synthetic identity. Live Entra validation, RBAC, remote networking, durability and provider limits remain untested. Match the emulator to the installed SDK before investigating SAS failures. Azurite 3.35.0 rejected a valid request for the 2026-10-06 service version here.

The test closes its own service, removes temporary keys and media and saves the last successful report in results/azurite.json. Keep the emulator installation outside the SDK dependency tree.
