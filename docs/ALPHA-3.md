# Alpha.3 local validation
## Where an upload spends time

The source upload, FFmpeg processing and final storage publication are separate operations. Each rendition batch reserves 80% of its progress for encoding and 20% for publication. The SDK uploads independent segments before the variant playlist, persists encryption material before the master and waits for storage commit and temporary output cleanup before reporting completion. For queued work, wait for the completed job and its manifest. A progress event alone cannot confirm success.

Azure, S3 and R2 default to three simultaneous objects. Set `uploadConcurrency: 1` for constrained connections. Multipart concurrency multiplies per-object concurrency. Custom adapters remain serial unless explicitly configured. A per-object timeout signals cancellation through the fourth argument of `put`. Propagate it to the storage client. A timeout cannot stop a client that ignores cancellation. Reconcile partial objects before retrying `STORAGE_TIMEOUT`. Instrument key persistence, transaction commit and cleanup separately if progress stays at 98–99%.

## Polling and playback

Reuse a queue instance across authorized requests so overlapping reads for the same UUID share one Redis lookup sequence. The SDK exposes `queue.status(assetId)`. Your application owns the HTTP status endpoint. Check asset access before looking up the job. For example, inside an authenticated Fetch handler after authorization:

```ts
const status = await queue.status(assetId)
return Response.json(status, {
  status: status ? 200 : 404,
  headers: { "Cache-Control": "private, no-store" }
})
```

Disable automatic ETags and CDN revalidation on that route. Fetch with `cache: "no-store"`, wait for each request to finish before scheduling another, and stop on completion, failure or authorization denial. Preserve the last snapshot on HTTP 304 and never parse a body from it. Poll job state only during processing. Mount the VOD manifest once ready.

The signed media gateway reuses the signed URL once when the origin returns a bodyless 304. Both requests share one deadline. Repeated 304 responses become 502. Custom media readers must return a complete response. Keep private manifests and keys out of shared caches.

## Repeatable checks

After installing the locked dependencies with optional peers, run:

```sh
npm run packages
node scripts/lean.mjs
node scripts/cycles.mjs
node --test --test-concurrency=1 "tests/*.test.mjs"
node scripts/eval.mjs
node evals/storage-concurrency.mjs
node evals/playback-recovery.mjs
node evals/virtual-cdn.mjs
node evals/cdn-buffer.mjs
node evals/cdn-buffer.mjs normal
node evals/cdn-buffer.mjs background
node tests/congestion.mjs --require-two-segments
node evals/redis-recovery.mjs
```

The video evaluation uses synthetic 12-second, 30 fps clips with audio. It checks ciphertext bandwidth against each playlist, decrypts the output and checks stream metadata and decoded frame counts. It does not measure perceptual quality. The storage fixture delays each write by 50 ms. Browser and Redis checks require local browser and Redis binaries. Validate production latency separately with per-stage timings and sanitized request headers.

The CDN browser check uses two independent Chrome sessions and a shared in-memory segment cache, a 100 ms simulated origin delay and a single upstream 304 on the first segment. Inspect `results/cdn-buffer.json` for browser GET statuses, resource duration, time from play to playing, peak buffered seconds, post-start waits and dropped frames. Cold startup includes the retry. Compare runs on an idle machine. The optional `normal` and `background` modes run a separate 1080p FFmpeg encoder during playback. The background mode gives it low CPU priority and one codec thread. The congestion check measures the time to request and display a lower rendition. The built-in hls.js player defaults to a four-second forward buffer, aligns level fragment boundaries with buffered audio/video end to avoid re-downloading already-buffered segments on switch, and aborts slow high-bitrate requests in auto mode when starvation or throughput collapse is detected. Explicit buffer settings and native-player behavior differ. In the final Windows Chrome run with a live background 1080p FFmpeg encoder running, 240p appeared after 7.95 seconds at 700 kbps and 7.99 seconds at 300 kbps (7.98 s and 7.95 s idle). Both met the eight-second target with 0 ms of rebuffering.
