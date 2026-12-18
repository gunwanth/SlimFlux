# SDK load and access checks

## Current archives and imports

Windows x64 with Node 22.23.1. Each median covers five fresh processes. The server now defers its two binary wrappers and the player accepts an injected engine. The server's measured import heap fell from 1,958 to 1,733 KiB across these runs. Import time varied with system load. This sample does not demonstrate a cold-start speedup.

| Import | Median ms | Heap KiB | ESM gzip bytes |
| --- | ---: | ---: | ---: |
| @slimflux/video-auth | 52.31 | 528 | 1044 |
| @slimflux/video-auth/local | 95.71 | 772 | 1655 |
| @slimflux/video-auth/azure | 91.5 | 533 | 2063 |
| @slimflux/video-auth/aws | 71.1 | 592 | 777 |
| @slimflux/video-auth/edge | 47.47 | 537 | 2549 |
| @slimflux/video-playback | 46.17 | 526 | 1785 |
| @slimflux/video-server | 136.37 | 1733 | 5410 |
| @slimflux/video-server/queue | 75.84 | 605 | 1099 |
| @slimflux/video-server/azure | 101.46 | 1457 | 672 |
| @slimflux/video-server/s3 | 86.42 | 1080 | 765 |

The [release assessment](RELEASE.md) lists current archive sizes and native tool costs. See the [production assessment](PRODUCTION.md) for throughput and playback.

## Earlier import comparison

Windows x64, Node 22.23.1, baseline 57e9db6. Run `npm run packages` followed by `node scripts/loads.mjs`. Each entry is imported in five fresh Node processes. Times are medians measured inside Node, excluding process startup. Heap deltas are approximate. Gzip covers one ESM file, excluding peers, declarations and native binaries.

| @slimflux entry | Before ms | After ms | Heap before / after KiB | After gzip bytes |
|---|---:|---:|---:|---:|
| video-auth | 74.67 | 42.04 | 529 / 529 | 1209 |
| video-auth/local | 70.45 | 45.66 | 772 / 773 | 1868 |
| video-auth/azure | 4124.09 | 41.62 | 11700 / 534 | 2190 |
| video-auth/aws | 1018.18 | 186.14 | 8930 / 2841 | 809 |
| video-auth/edge | 63.69 | 37.83 | 530 / 533 | 2018 |
| video-playback | 62.66 | 30.53 | 524 / 525 | 1705 |
| video-server | 222.39 | 114.58 | 1879 / 1877 | 3968 |
| video-server/queue | 3517.05 | 36.90 | 13296 / 607 | 1302 |
| video-server/azure | 83.59 | 64.36 | 1459 / 1459 | 861 |
| video-server/s3 | 941.27 | 50.10 | 8565 / 1082 | 973 |

The unchanged auth root also varied substantially between runs. Machine load and filesystem caching affect timing. The strongest evidence of deferred work is the lower heap use for queue, S3 and Azure authorization. Their first operations still pay peer initialization costs. CloudFront signing remains synchronous. Prewarm clients when first-request latency matters.

## Installation and runtime

The checked pack command caps compressed archives at 18 KiB for auth, 8 KiB for playback and 20 KiB for server. It verifies optional peer lists and export paths. In the earlier comparison the limiter increased the gzip size of the edge entry from 1224 to 2018 bytes. Playback grew from 1317 to 1705 bytes. The auth root remains unchanged.

The largest install cost on this machine is 105,423,872 bytes for FFmpeg and 105,221,120 bytes for ffprobe. Install video-server only on processing hosts. Browser integrations need video-playback and optionally hls.js. The separate auth package needs neither native binary.

## Unauthorized load

The local baseline called identify 1,000 times for 1,000 simultaneous denied session requests. With the configured guard, the test rotates asset IDs under one client key. Ten requests reach identify and receive 403. The other 990 receive 429. It also checks a second client and expiry. This synthetic test measures avoided authorization work. It does not measure network throughput or distributed attack resistance.

Run `npm test` for SDK regression checks and `npm run check-pack` after packing to verify imports with and without optional peers. See [client key selection and deployment limits](../packages/auth/README.md#limit-unauthorized-requests).
