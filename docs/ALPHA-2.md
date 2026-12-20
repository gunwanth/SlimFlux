# Alpha.2 release notes

Release `0.1.0-alpha.2` on `release/alpha-2` (based on `0.1.0-alpha.1`). `@slimflux/video-server` ships native ESM and CJS sharing process-level admission and disk reservations via a global runtime symbol, strict TypeScript consumers of Azure and queue subpaths must install the corresponding provider peers, `signedPlayback` caches immutable `init.mp4` alongside `.m4s` segments while keeping viewer authorization and playlist/key bypass intact, and public/configuration/peer errors expose structured `{ code, retryable }` payloads.

See [state flows, error codes and retry actions](STATE-FLOWS.md) for the integration contract.

## Local worker example

```ts
import { local, processVideo } from "@slimflux/video-server"

export async function encode(input: string) {
  return processVideo({
    input,
    storage: local("./private-vod"),
    requireAtomic: true,
    resources: { threads: 2, memoryBudgetMiB: 768 },
    uploadConcurrency: 2,
    onProgress: ({ stage, percent }) => console.log(stage, percent),
  })
}
```

Use the same memory budget on concurrent calls to this module. The scheduler estimates 128 MiB plus 32 bytes per source pixel and 96 per simultaneous output pixel. These are planning assumptions. The default budget is half host RAM. The scheduler also checks 75% of currently available memory, and restricts the number of outputs using CPU parallelism and threads. An explicit batchSize overrides the CPU heuristic. Pixel and memory checks still apply. Set a container or OS limit for hard enforcement across processes. An admission rejection can be retried later only when the error carries retryable true.

The server reuses measured HLS segment sizes when publishing the same immutable files. Run `node evals/calls.mjs` to compare native invocations, segment metadata reads and unique object writes. Tag errors with the operation in your own logs. Return only a safe code to viewers. Causes can include private paths, URLs or provider details.

## Private playback example

Use a server endpoint that checks viewer permissions and sets a private cookie. It should return the same manifest URL and a new expiry in Unix milliseconds on renewal. The controller belongs to the component or page that owns the video element.

```ts
import { mount } from "@slimflux/video-playback"

export function start(video: HTMLVideoElement, assetId: string, signal: AbortSignal) {
  return mount(video, {
    signal,
    bufferSeconds: 12,
    abr: { strategy: "conservative", maxHeight: 1080 },
    retry: { attempts: 2, backoff: "exponential" },
    async refresh() {
      const response = await fetch("/session/" + encodeURIComponent(assetId), {
        method: "POST", credentials: "same-origin", signal
      })
      if (!response.ok) throw new Error("Session denied")
      return response.json()
    },
    onMetrics: ({ droppedFrames, rebufferRatio }) =>
      console.log({ droppedFrames, rebufferRatio })
  })
}
```

Handle rejection from `start` for initial errors and supply `onError` in the mount options for subsequent failures. Abort the controller on teardown. The HLS retry setting covers eligible resource requests. A closed player requires a fresh mount. A 401, 403 or 429 stops retries.

## Integration boundaries

- **Server** — Run `recoverUploads(root, { exclusiveStartup: true })` once before starting any writers against a private resumable directory. This removes abandoned locks without checking process liveness. Online sweeps skip locked uploads. Start `scheduleCleanup(root, 60_000, 86_400_000, onError)` explicitly and call the returned function at shutdown. Expiry applies to resumable state. Completed MP4s remain. This does not recover a one-shot stream.
- **Publication** — `requireAtomic` requires a transactional adapter. Plain object stores still publish the master last and need provider-specific cleanup. Key persistence and object publication are separate operations. Reconcile failed commits before retrying. `signedPlayback` routes immutable `/init.mp4` and `.m4s` objects through `segments` while bypassing playlists and `/keys/...`.
- **Encoding** — Default CPU encoding remains balanced. Auto tries Intel QSV for balanced jobs without an explicit CRF. A failed probe or hardware batch falls back to software. Thread and pixel budgets constrain individual jobs. Use a worker pool to bound aggregate memory. Progress percentages are estimates and only reach 100 after publication.
- **Authorization** — Rotate by installing the new signing secret and passing the outgoing secret with an absolute millisecond deadline. Back the optional revocation callback with the application's shared session store. Unavailable revocation checks deny access. Audit callbacks cover session issuance and verification. Keep keys and SAS URLs out of logs.
- **Playback** — ABR and retry options apply to hls.js. Native playback and injected engines manage their own network behavior. Pass an AbortSignal to both mount and the session fetch. Startup includes time waiting for the user to press play.

## Windows x64 observations

60 tests passed. All 11 entry points passed import and type checks. No new dependencies or detected cycles. Archive sizes exclude installed native tools and optional peers. `@slimflux/video-server` ships standalone pure ESM (`dist/index.js`) alongside CJS (`dist/index.cjs`), raising its compressed limit to 32 KiB.

| Archive | Bytes | Limit |
| --- | ---: | ---: |
| auth | 16946 | 18432 |
| playback | 8065 | 8192 |
| server | 30326 | 32768 |

Chrome with encrypted 4-second HLS segments and conservative ABR produced the following single runs (`node tests/congestion.mjs --policy --matrix --require-two-segments`). Request time measures when the player requested a lower level. Display time includes buffered high-quality video.

| Buffer target | Throttled kbps | Request ms | Display ms | Rebuffer ms | Dropped during congestion |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 4 s | 700 | 587 | 3965 | 0 | 6 |
| 4 s | 300 | 4282 | 7907 | 0 | 3 |
| 12 s | 700 | 4326 | 7946 | 0 | 3 |
| 12 s | 300 | 421 | 7911 | 0 | 4 |

In this recorded matrix the strict 8-second two-segment target passed for 4 of 4 requests and 4 of 4 visible downgrades with 0 ms rebuffering across all four runs, and all runs recovered upward after bandwidth was restored. Because 4-second segments sit near the 8,000 ms boundary when a pre-buffered segment completes right at drop (`seg3` starts at 8.0 s after `seg1`), single-run frame timing near `~7.9–8.0 s` remains sensitive to segment boundary phase.

All four encoded renditions retained 1,320 frames. The 503 manifest simulation recovered on request two at 240p. The 403 and 429 cases stopped after one request each.

### Encoding quality

Both runs decoded a 270-frame fixture, retained all frames in each of four outputs and placed keyframes at frames 0, 120 and 240. Segment durations were 4, 4 and 1 seconds. SSIM compares only the decoded 720p rendition against the source. Output bytes include all renditions.

| Encoder | Time | Output bytes | Savings | SSIM |
| --- | ---: | ---: | ---: | ---: |
| libx264 CRF 24 | 14.772 s | 3,685,466 | 56.33% | 0.991960 |
| Intel QSV | 15.486 s | 5,165,044 | 38.80% | 0.990376 |

The encoders use different rate control. CPU was faster and smaller for this synthetic source. This single fixture cannot predict performance on customer footage. An earlier nine-object simulation with 50 ms latency measured publication times of 968, 367, 260 and 184 ms at concurrency 1, 2, 4 and 8.

## Acceptance evidence

| Check | Local result | Scope |
| --- | --- | --- |
| Repeated processing | On a five-second 720p fixture, automatic batching used one FFprobe and one FFmpeg process. Batch size one used four encodes. Both read eight segment sizes once each and wrote 17 unique objects | CPU and available memory influence the automatic plan |
| Worker admission | A concurrent encode was rejected while another held the budget. A subsequent encode succeeded after the failed job released its reservation | Shared module in one Node process |
| Azurite | Nine objects verified. Authorized playback returned 200. Bare, modified and expired requests returned 403. Object binding, overwrite protection and revocation passed | Local TLS and synthetic identity only |
| Virtual CDN | 100 authorized requests, 99 cache hits, one signature and one origin read. Unauthorized cache access blocked | Local simulation |
| Resume | 32 MiB across 64 chunks, eight replays rejected | Separate restart test simulates death while holding a lock |
| SHA-512 | Prefix and full digest matched, corrupt final chunk rejected | Supply expectedSha512 on the first resumable chunk |
| Cleanup | Timed sweep removed idle state and a separate sweep skipped busy locks | Exclusive startup required for abandoned locks |
| Atomic visibility | Manifest inaccessible until commit, rollback left zero orphan directories | Local transactional adapter |
| Progress | Increasing 0–100, no 100 after failed commit | Probe, encode, publish, complete |
| Hardware fallback | Simulated unavailable QSV probe led to a real libx264 encode | Explicit QSV tested separately on device |
| Rotation and revocation | Protected key returned 200 then 403 after revocation, grace rechecked after async lookup | Server callbacks must be wired on each request |
| Playback retries | Two transient 503s recovered, observed delays 973 and 1016 ms. Persistent 503 stopped after three requests with delays 536 and 1016 ms | Manifest only. 401, 403 and 429 stopped after one request each |
| Process memory | 60 MiB and 72 MiB peak RSS for 16 and 256 MiB sources | Fresh Node processes, 1 MiB chunks, streaming verification. Regression threshold below 64 MiB growth. Excludes FFmpeg |
| Stress | Seven checks passed. Limiter admitted 10 of 10,000. Offline Azure test made 903 signatures with one delegation grant | Simulated origin |
| Security | npm audit reported zero advisories including zero high and critical | Lockfile snapshot only. Excludes native binary review |
| Package compatibility | 11 imports, both module formats, TypeScript, zero detected cycles | Windows x64 Node 22, local npm archives |

The separate 180-frame stress fixture took 6.487 seconds with one rendition per decode and 3.360 seconds with four. Both produced 2,743,469 bytes from 5,646,872 bytes across all four levels, saving 51.42%. Some tests ran concurrently. Repeat on an idle machine before setting performance thresholds.

## Repeat locally

Run from the repository root with dependencies installed. Browser evaluations use local Chrome. The hardware comparison needs Intel QSV.

```sh
npm run packages
npm run check-pack
node scripts/cycles.mjs
node --test --test-concurrency=1 tests/*.test.mjs
npm audit --audit-level=high
node evals/calls.mjs
node evals/upload-memory.mjs
node evals/stress.mjs
node evals/virtual-cdn.mjs
# Requires local Azurite tools and OpenSSL
node evals/azurite.mjs
node evals/storage-concurrency.mjs
node evals/hardware.mjs
node evals/playback-recovery.mjs
node tests/congestion.mjs --policy --matrix
```

Add `--require-two-segments` to the congestion command to fail when any visible downgrade exceeds 8 seconds. The ordinary matrix records the timing and checks that downgrades occur and source frame counts survive encoding.

For production use, repeat congestion measurements under controlled load, test full-size physical uploads, validate real provider transactions and authorization, and run cross-platform builds. Poster generation, saved playback position and further distributed limiter tuning remain follow-up work.
