# Verification status

SlimFlux is an alpha SDK. The following checks describe local development runs. Timings depend on the platform, input, network simulation and encoder build.

## Local checks

See the [production review](PRODUCTION.md) for upload limits, the latest congestion measurements and release criteria. The earlier short-buffer benchmark below used a different setup.

| Area | Evidence |
| --- | --- |
| Packaging | Ten entry points imported from packed ESM and CommonJS builds with TypeScript declarations. A clean consumer encoded HLS with system tool discovery disabled. |
| Encoding | Synthetic 30 fps clips at 360p, 720p and 1080p produced eleven renditions in total. All retained the source frame count. |
| Private playback | Anonymous, expired, revoked, wrong-asset and wrong-scope requests were rejected. An offline verification decrypted four fragments from a Docker worker output volume. |
| Queue | Redis and BullMQ processed an encrypted job, suppressed duplicate submissions and expired the queue load snapshot. |
| Browser | Headless Chrome exercised seeking, manual quality changes, automatic switching and session renewal. |

## Congestion benchmark

With a 56-second synthetic source and about 7.9 seconds of buffered HD video, Chrome switched from 1080p to 240p in both short simulated congestion tests. This benchmark predates the switch to npm-installed FFmpeg. Run `npm run check-congestion` for measurements on your own machine.

| Network change | First lower request | First lower frame | Rebuffering | Browser drops during congestion |
| --- | ---: | ---: | ---: | ---: |
| 10 Mbps to 700 Kbps | 2.14 s | 7.97 s | 0 ms | 2 |
| 10 Mbps to 300 Kbps | 2.23 s | 7.98 s | 0 ms | 0 |

All five encoded variants decoded to 1,680 frames. Total HLS storage was 45.22 MB for an 84.26 MB input. The 1080p rendition scored 0.992 SSIM against this source. These measurements do not predict compression or buffering for arbitrary footage.

## Open work

- Investigate the end-of-stream stall observed at 55.9 seconds on a stream-copy loop. The continuous clip finished normally.
- Test native HLS on Safari and iOS, variable frame rates, long sessions and background tabs.
- Measure worker concurrency, restart recovery, temporary disk demand and the cost of encoding each rendition separately.
- Verify private origins and expired viewer denial on warm cache hits for Azure, CloudFront and Cloudflare. Current cloud checks use simulated transports or offline signing.
- Integrate application-specific identity, production key storage and upload recovery before deployment.
