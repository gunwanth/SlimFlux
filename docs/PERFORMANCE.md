# SDK load and access checks

## Import optimization baseline before the short-clip fix

Windows x64 with Node 22.23.1. Run `node scripts/loads.mjs` after packaging. Each median covers five fresh processes. Import time excludes process startup and varies with host load. Heap deltas are approximate. Byte counts measure individual ESM files. The Azure and local auth adapters also load the shared edge module. Neither loads Redis.

| Import | Median ms | Heap KiB | ESM bytes | ESM gzip bytes |
| --- | ---: | ---: | ---: | ---: |
| @slimflux/video-auth | 43.99 | 530 | 1765 | 962 |
| @slimflux/video-auth/local | 57.92 | 1118 | 1132 | 650 |
| @slimflux/video-auth/azure | 48.02 | 575 | 977 | 611 |
| @slimflux/video-auth/aws | 42.1 | 594 | 1120 | 719 |
| @slimflux/video-auth/edge | 50.16 | 535 | 4282 | 1972 |
| @slimflux/video-auth/redis | 43.92 | 529 | 1795 | 945 |
| @slimflux/video-playback | 52.23 | 524 | 3598 | 1682 |
| @slimflux/video-server | 158.37 | 1735 | 13472 | 5845 |
| @slimflux/video-server/queue | 43.01 | 592 | 2367 | 1175 |
| @slimflux/video-server/azure | 46.94 | 755 | 1778 | 959 |
| @slimflux/video-server/s3 | 51.12 | 755 | 1846 | 977 |

Moving distributed limits into /redis and minifying identifiers reduced the edge entry from 7,744 to 4,282 bytes (2,872 to 1,972 gzip). The playback entry fell from 4,773 to 3,598 bytes. The three compressed archives together went from 38,046 to 36,615 bytes. These totals exclude separately installed dependencies. This comparison measures size only. The before and after runs had different background load.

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
