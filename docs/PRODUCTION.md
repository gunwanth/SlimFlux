# Production readiness

**0.1.0-alpha.0 · 17 December 2026**
Use a controlled pilot with small inputs and private storage. The release gates below remain open for shared, multi-tenant infrastructure. Measurements come from local synthetic workloads on Windows x64 with Node 22.23.1. They do not establish hosted throughput.

See [evaluation commands and deployment options](EVALS.md) for setup and reproduction. All measurements below use synthetic media or binary payloads. Distinguish transfer, complete file staging and video processing when planning capacity.

## Release assessment

The loopback stress test transferred 107,374,182,400 bytes in 3,457.808 seconds with matching sender and receiver SHA-256 hashes. It synchronized a reusable 256 MiB disk window 400 times. Sampled peak Node RSS was 69.3 MiB. This test ran alongside other work and included host slowdowns. It verifies cumulative transfer and write volume. A complete 100 GiB file still requires a larger staging volume.

| Area | Locally verified | Remaining release evidence |
| --- | --- | --- |
| [Ingress](../packages/server/src/pipeline) | 1 GiB retained and read back with SHA-256 verification, 128 chunks and eight offset checks. Of 16 racing first chunks, one won. With 45,803,307,008 bytes free, a 100 GiB request stopped before its first chunk. | Retain a complete 100 GiB file, run encoding and check cleanup on a sufficiently large host. Coordinate disk quotas across tenants, scratch volumes and processes. |
| [Storage](../deploy/publication.mjs) | Failed third write left zero local attempts. A competing commit preserved the first winner. Offline journal recovery removed only a losing attempt in the simulated provider. | Use the versioned wrapper with durable shared metadata. Validate cleanup against real object stores, including abandoned keys and multipart parts. |
| [Authorization](../packages/auth/src/redis.ts) | A local burst of 10,000 denials produced 9,990 rate limits. Two clients sharing a real Redis 8.12.2 instance admitted 10 checks and rate-limited 990 requests. Missing key restoration, wrong keys and corrupted runtime keys were tested. | Exercise shared quotas against deployed Redis. Check tenant isolation, multiple tabs, revocation on cache hits and restoration from independent key backups. |
| [Worker](../deploy/worker.mjs) | Real BullMQ 5.81.6 workers passed duplicate suppression, retries, forced termination, encrypted redelivery, Redis persistence and Sentinel failover. | Docker returned HTTP 500 and WSL returned 0x80072747. Independent Windows Redis processes supplied the test environment. Validate separate hosts, network partitions and production Sentinel settings. |
| [FFmpeg](../packages/server/src/media/arguments.ts) | Shared decoding produced four playable variants with matching frame counts, audio and equal aggregate bytes. | Measure multiple long jobs, peak disk and resident memory, cancellation and sustained throughput per host. |
| [Delivery](../packages/auth/src/azure.ts) | One simulated delegation grant produced 903 per-object signatures. Unauthorized and revoked viewers were tested separately. | Verify private Azure, S3, R2 and CDN configurations with tenant credentials. Test expiry and rotation on live origins. |
| [Adaptive playback](../tests/congestion.mjs) | The 12-second hls.js target avoided rebuffering in the measured profiles. Rendering drops remain. | Repeat across device classes, variable rates, background tabs, native Safari and longer sessions. |
| [Monitoring](../deploy/metrics.mjs) | A sequence of 1,000 synthetic events verified a bounded p95 window, redaction and threshold alerts. | Connect logs to monitoring, test alert delivery and monitor oldest queue age independently of worker events. |

## Local Redis and worker recovery

The [recovery evaluation](../evals/redis-recovery.mjs) used a checksum-verified [Redis Windows port](https://github.com/redis-windows/redis-windows/releases/tag/8.12.2) on a single Windows x64 host. It used fresh password-protected loopback instances and disposable data directories.

| Test | Result |
| --- | --- |
| Duplicate burst | 1,000 submissions across 100 UUIDs led to exactly 100 successful job completions. One injected exception was retried. |
| Failed job | A persistent failure stopped after three total attempts. |
| Worker death | A worker was killed at 25% progress. Its replacement processed the stalled job once. Recovery took 60.109 seconds at the default 30-second scan interval, then 35.176 and 35.200 seconds with five-second checks. Lock expiry still limits recovery. |
| Encrypted worker | A real 360p input produced two renditions. The test removed its queue record, original source and runtime key. A restarted worker restored the original key from sealed storage and reused the published result. |
| Redis process restart | After an explicit AOF sync, the primary was killed. Reload retained a completed job, a failed job and all 100 waiting jobs. |
| Manual promotion | All 101 waiting jobs survived. The final promotion and queue check took 162 ms. |
| Automatic failover | Three Sentinels with quorum two and a three-second detection threshold elected a new primary in 4.466 seconds. The same producer enqueued after 5.193 seconds. A new worker completed 100 replicated jobs and one post-failover job. |

The test waits for replica acknowledgement before killing the primary. Asynchronous writes without that acknowledgement can still be lost. A single host cannot establish cross-host availability. The default Compose file uses one Redis service. The automatic failover evaluation uses the SDK's Sentinel connection option separately. Only the encrypted worker test encodes video. The burst and failover tests use lightweight processors to isolate queue behavior.

## Storage limits

The [database-backed playback test](STORAGE.md) stored 13 HLS objects totaling 1,683,715 bytes in SQLite. Anonymous access was rejected before the media lookup. Chrome played encrypted 240p and 360p variants and sought successfully. Hosted provider quotas and network behavior remain unverified. A separate worker fixture grew from 541,384 bytes to 670,767 bytes across two renditions, about 23.9% more than the input. Enforce output quotas on aggregate measured bytes.

## Encoder measurements

The 12-second encrypted upload and retrieval test preserved 360 frames across all 11 renditions from three inputs. The 1080p job spent 42.715 seconds in FFmpeg out of 43.327 seconds of processing. The sequential encoder remains the primary bottleneck.

| Input | Source bytes | Combined output bytes | Processing seconds |
| --- | ---: | ---: | ---: |
| 360p | 3,025,994 | 1,554,193 | 3.872 |
| 720p | 11,298,331 | 5,384,032 | 16.381 |
| 1080p | 23,345,513 | 9,926,700 | 43.327 |

A separate six-second 720p fixture took 30.971 seconds with batch size 1 and 16.784 seconds with batch size 4. The latter took 45.8% less wall time in this pair. Both produced 2,743,469 bytes, a 51.4% saving, and all four outputs retained 180 frames. Other workloads were running on this development machine. Repeat in alternating order on a dedicated worker before sizing a fleet.

## Chrome under throttling

Each trial starts at 10 Mbps. The buffer target and actual available seconds can differ. Request and display times are measured from the bandwidth change. Drops count browser frames during congestion. A lower request and the first displayed lower frame can come from different segments.

| Source | Target | Link | Actual buffer | Request | Display | Stall | Dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 720p | 4 s | 700 Kbps | 3.22 s | 5.609 s | 12.368 s | 5.005 s | 13 |
| 720p | 4 s | 300 Kbps | 6.63 s | 4.870 s | 11.883 s | 5.146 s | 2 |
| 720p | 12 s | 700 Kbps | 7.89 s | 2.179 s | 7.969 s | 0 s | 5 |
| 720p | 12 s | 300 Kbps | 11.87 s | 2.288 s | 7.970 s | 0 s | 2 |
| 1080p | 12 s | 700 Kbps | 7.84 s | 2.111 s | 7.955 s | 0 s | 16 |
| 1080p | 12 s | 300 Kbps | 7.80 s | 2.213 s | 7.898 s | 0 s | 2 |

A repeat on the same 1080p source requested lower quality at 2.082 and 2.788 seconds and displayed it at 7.998 and 7.801 seconds for 700 and 300 Kbps respectively. Both trials had zero stalls. The browser dropped 17 and 1 frames during throttling and 27 and 12 over the full sessions. The loopback stress test was still running during part of this repeat.

The 56-second 1080p test retained 1,680 frames at every level. The 1080p rendition scored 0.992006 SSIM. Combined storage fell from 84,262,585 to 45,242,807 bytes. The browser dropped 104 and 7 frames over the two full playback sessions while other evaluations ran. These are separate from the congestion counts above. A previous unconstrained 700 Kbps test buffered 43.91 seconds in advance and never demonstrated a downgrade.

## CI and release checklist

The dependency check found four type-only imports back into public entry points. Gateway handlers now use [policy types](../packages/auth/src/gateway/policy.ts), and server jobs and local storage use the [storage contract](../packages/server/src/storage/types.ts). Consumers can continue to import PlaybackPolicy and Storage from their original public paths. The [cycle check](../scripts/cycles.mjs) follows static workspace dependencies, imports, re-exports, TypeScript type references and literal import or require calls. Dynamically computed paths and dependency internals outside SlimFlux are outside its scope.

The cancelled macOS job in SDK run #12 failed during hosted runner allocation. There is no macOS test result for that job. Retain correlation ID `3b3b2a55-87a8-4037-8c06-0181696c7c50` for GitHub support if allocation failures recur.

- [SDK](../.github/workflows/test.yml) runs guard and isolated checks on pull requests and main pushes. Main also runs Ubuntu, Windows and Intel macOS independently. A failed matrix leg leaves the others running.
- [Apple Silicon](../.github/workflows/apple-silicon.yml) runs Tuesdays at 04:17 UTC and manually on main. Both platforms use the [same verification steps](../.github/actions/verify-sdk/action.yml). Check [runner availability](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) when updating labels.
- Before a release, confirm successful runs for the **same commit** on both Mac architectures, Linux and Windows. ARM64 is outside the per-push matrix. A scheduled pass on a different revision leaves that release unverified. Review required check names if branch rules reference the former macOS label.
- Record p95 queue wait, processing time per source minute, peak disk usage, provider failures, playback startup and stall ratio under the intended concurrency. Establish capacity limits and rollback thresholds from that run.
