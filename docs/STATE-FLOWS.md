# SlimFlux alpha.2 state flows and recovery

These diagrams describe the local build. State names explain transitions. Only the quoted API fields, event values, codes and HTTP statuses are returned to applications. Callers must authenticate and authorize each request and keep staging directories private.

## 1. video-server · reuse an interrupted upload

```mermaid
stateDiagram-v2
  [*] --> Inspect
  Inspect --> New: uploadStatus returns null
  Inspect --> Compare: incomplete offset and prefix hash
  Compare --> Append: source prefix matches
  Compare --> Restart: prefix mismatch
  New --> Append: offset zero and expectedSha512
  Append --> Inspect: interruption or UPLOAD_OFFSET_MISMATCH
  Append --> Wait: busy lock or DISK_CAPACITY_EXCEEDED
  Wait --> Inspect: contention or capacity resolved
  Append --> Append: synced chunk and next offset
  Append --> Verify: total reached
  Verify --> Restart: UPLOAD_INTEGRITY_FAILED
  Verify --> InputReady: hash matches and hard link succeeds
  Restart --> New: new authorized UUID
  Inspect --> InputReady: already complete
  InputReady --> [*]
```

Supply the original file's trusted lowercase 128-character SHA-512 hex digest as `expectedSha512` on the first `appendUpload`. It stays pinned across restarts. A missing digest on subsequent calls cannot disable the check. Without an initial digest the legacy contract checks length only. The source digest must come from a trusted record to establish provenance.

```ts
import { appendUpload, uploadStatus } from "@slimflux/video-server"

// hashPrefix and readChunk belong to the source transport.
const state = await uploadStatus(root, assetId, true)
if (!state?.complete) {
  const offset = state?.offset ?? 0
  if (offset && state && "sha512" in state &&
      state.sha512 !== await hashPrefix(offset)) {
    throw new Error("Source prefix changed")
  }
  const chunk = await readChunk(offset, Math.min(16 * 1024 ** 2, total - offset))
  const next = await appendUpload({root, assetId, total, offset, chunk, expectedSha512})
  // Persist next.offset only after success. next.input is private.
}
```

Use the third argument only on resume. Hashing the entire prefix under the lock on every chunk would cause quadratic I/O. The final hash reads the source once. `processUpload` is a separate one-shot stream API.

| Error or result | Purpose | Caller action |
| --- | --- | --- |
| UPLOAD_INVALID / UPLOAD_LIMIT_EXCEEDED | Invalid chunk, UUID, digest, length or size | Correct input before resubmitting |
| UPLOAD_OFFSET_MISMATCH | Another write advanced the offset | Re-read status and compare the prefix |
| UPLOAD_CONFLICT | Changed total or pinned digest | Reconcile source identity |
| UPLOAD_INTEGRITY_FAILED | Full hash failed, final append rolled back | Recheck source and prefix, restart with a new UUID on mismatch |
| UPLOAD_STATE_INVALID | Metadata inconsistent or full part awaiting recovery | Run recovery under correct ownership, never blindly append |
| UPLOAD_COMPLETE | Input exists | Use the completed status, avoid replay |
| EEXIST on lock | Another writer or abandoned lock | Bounded wait, inspect state, never steal a live lock |
| DISK_CAPACITY_EXCEEDED | Insufficient staging space | Retry after freeing capacity |

Only the offset mismatch and capacity codes above set `retryable: true`. An OS error can carry its own code. During exclusive startup, stop all writers before reclaiming locks. Online cleanup skips busy items. Expired inactive resumable parts and metadata are removed on a sweep. A completed MP4 is retained. A corrupt full part cannot pass pinned verification during recovery. It stays private until expiry. Cleanup does not cover process death in a one-shot stream.

## 2. video-server · compression and publication

```mermaid
stateDiagram-v2
  [*] --> Probe: probe 0
  Probe --> Select: limits accepted
  Select --> QSV: auto and balanced probe succeeds
  Select --> CPU: CPU preset or unavailable device
  QSV --> CPU: auto batch fails
  QSV --> Stage: encode 1 to 97
  CPU --> Stage: encode 1 to 97
  Stage --> Select: next batch
  Stage --> Publish: publish 98
  Publish --> Ready: commit then complete 100
  Publish --> Cleanup: STORAGE_COMMIT_FAILED
  CPU --> Cleanup: TRANSCODE_FAILED
  Cleanup --> [*]
  Ready --> [*]
```

Progress reports increasing whole percentages. ETA is optional. Percent measures pipeline progress, not encoded frame count. Automatic fallback keeps the high-water mark. A forced hardware encoder does not opt into fallback. Local transactions stage away from the final UUID and rename on commit. Keep staging paths outside public routing. External stores must implement equivalent guarantees. Encryption-key persistence is separate.

| Code | Purpose | Next action |
| --- | --- | --- |
| INVALID_BATCH_SIZE / INVALID_JOB | Invalid job configuration | Correct the job before enqueueing |
| INPUT_NOT_FOUND / INPUT_UNREADABLE | Source missing or inaccessible | Check the private upload record and paths |
| PROBE_FAILED | FFprobe or metadata validation failed | Inspect the source locally |
| INVALID_PIXEL_BUDGET | Largest output cannot fit | Increase the pixel limit |
| ENCODE_CAPACITY_EXCEEDED | Encoding estimate exceeds available memory | Back off only if retryable is true. A false flag means the configured budget cannot fit one rendition |
| STORAGE_WRITE_FAILED | Provider rejected an object | Reconcile staged data before replay |
| STORAGE_TRANSACTION_REQUIRED | Strict publication requested without begin | Supply a transactional adapter |
| ENCODER_UNAVAILABLE | Missing executable during encoding | Repair binary resolution |
| TRANSCODE_FAILED | Final encode failed | Inspect cause and input before a new job |
| STORAGE_COMMIT_FAILED | Commit outcome uncertain | Check durable state and keys before replay |

Only retry a capacity rejection when its retryable flag is true. Cancellation, probe, validation, adapter and filesystem failures can still propagate original exceptions. Keep error causes and local paths out of client responses.

## 3. video-auth · session and protected requests

```mermaid
stateDiagram-v2
  [*] --> Verify: protected request
  Verify --> Scope: current key or previous key within grace
  Verify --> Deny: SESSION_DENIED
  Scope --> Deny: wrong asset or scope or expired
  Scope --> Revocation: configured callback
  Scope --> Allow: no callback and valid
  Revocation --> Deny: SESSION_REVOKED
  Revocation --> Deny: REVOCATION_UNAVAILABLE
  Revocation --> Deny: expiry or grace elapsed during lookup
  Revocation --> Allow: false and still valid
  Allow --> Verify: next protected request
  Deny --> [*]
```

| Signal | Purpose | Retry |
| --- | --- | --- |
| INVALID_SIGNING_KEY / INVALID_ROTATION | Invalid secret or deadline | Correct signing configuration |
| CREDENTIAL_PROVIDER_FAILED | Azure or CloudFront factory failed | Restore credentials |
| SIGNING_FAILED | Delegation, S3 presigning or CloudFront signing failed | Check the private cause before retrying |
| SESSION_INVALID | Invalid issuance parameters, thrown | Fix input |
| SESSION_ALLOWED | Session audit reports success | Continue with object authorization |
| SESSION_DENIED | Invalid or expired credentials | Request a new authorized session |
| SESSION_REVOKED | Revocation check denied | Stop using the session |
| REVOCATION_UNAVAILABLE | Revocation lookup threw | Deny now, restore backend before retrying |

Decision codes belong to server-side `onAudit`. Failed verification returns null. `keyResponse` returns 403 for a denied viewer or missing/invalid key. The host must invoke verification on each protected route. Already downloaded media cannot be recalled.

## 4. video-playback · reconnect and frames

```mermaid
stateDiagram-v2
  [*] --> Session
  Session --> Loading: valid manifest
  Loading --> Playing: first playing event
  Playing --> Buffering: waiting during playback
  Buffering --> Playing: frames resume
  Playing --> Loading: next media request
  Loading --> Backoff: eligible transient failure and budget remains
  Backoff --> Loading: retry timer elapsed
  Loading --> Closed: NETWORK_FAILED or MEDIA_FAILED
  Loading --> Closed: PLAYBACK_DENIED or RATE_LIMITED
  Playing --> Closed: SESSION_REFRESH_FAILED
  Playing --> Closed: destroy or abort
  Closed --> [*]
```

In conservative mode, the player samples active main video fragment downloads after at least 120 ms. When measured throughput falls below 55% of the current level bitrate, it requests the lowest automatic level, updates the bandwidth estimate and abandons the slow fragment. It skips paused, seeking, manual, completed and aborted loads. The visible switch depends on buffered frames and the next segment boundary.

For hls.js with `retry: { attempts: 2, backoff: "exponential" }`, the manifest gets one initial request plus up to two eligible retries. Nominal delays start at 500 ms, double and cap at 8 seconds. Attempts are per request. Native HLS and custom adapters own their own retry behavior. A session refresh failure closes playback. Initial mount rejection is handled by the caller.

| Code | Purpose | Next action |
| --- | --- | --- |
| INVALID_BUFFER / INVALID_ABR_POLICY / INVALID_RETRY_POLICY | Mount configuration invalid | Correct options |
| SESSION_INITIALIZATION_FAILED / SESSION_INVALID | Initial refresh failed or session validation failed | Obtain an authorized session |
| ENGINE_UNAVAILABLE | hls.js unavailable without suitable native playback | Check supported playback engines |
| PLAYBACK_DENIED | HTTP 401 or 403 | Reauthorize before remounting |
| RATE_LIMITED | HTTP 429 | Respect the service cooldown before remounting |
| NETWORK_FAILED | Fatal network event | No further SDK replay, check connectivity |
| MEDIA_FAILED | Native failure or fatal non-network engine event | Check decoding and media |
| SESSION_REFRESH_FAILED | Renewal or validation failed | Acquire a fresh session |
| QUALITY_UNAVAILABLE | No matching quality or invalid manual selection | Relax cap or select a valid index |

Built-in terminal callbacks report `code`, optional `status` and `retryable: false`. A manual quality error throws without closing a healthy player. Host adapters may return their original errors.

| Observable | Meaning |
| --- | --- |
| onBuffer startup | Waiting before first play or following reset |
| onBuffer buffering | Waiting during active playback |
| onBuffer playing | Playback started or resumed, waitMs reports elapsed wait |
| onMetrics | Mount-to-playing startupMs, cumulative droppedFrames when available, rebufferRatio and level |
| onQuality | Engine level index, not proof of display |
| Browser video frame callback | Actual displayed height and media time in the congestion evaluation |
| ffprobe | Encoded frame counts and segment keyframe positions |

## 5. Lightweight distribution across all packages

```mermaid
flowchart LR
  Build --> Pack
  Pack -->|archive exceeds budget| Block[Stop and inspect]
  Pack -->|within budget| Imports[Clean ESM CJS and TypeScript consumers]
  Imports --> Cycles[Source and generated cycle checks]
  Cycles --> Audit[Lockfile advisory audit]
  Audit -->|high or critical| Block
  Audit -->|checks pass| Local[Local evidence only]
```

Packaging failures use process exit status and assertion messages. Fix the cause before rerunning. Package bytes exclude optional peers and native binaries. Keep provider credentials server-side.
