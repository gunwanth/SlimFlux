# SlimFlux

[SDK load measurements and limits](PERFORMANCE.md) · [Configure request limits](packages/auth/README.md#limit-unauthorized-requests)

**Private adaptive video for TypeScript applications.** Turn a local MP4 into adaptive HLS, authorize each viewer through your existing identity system, and play the video in a browser. You choose where the media and encryption keys live.

[Quick start](#quick-start) · [System design](#system-design) · [API reference](API.md) · [Docker worker](deploy/README.md) · [Verification status](STATUS.md) · [Security](SECURITY.md)

**Alpha** · Node.js 22+ · ESM and CommonJS · [MIT](LICENSE)

| Package | Where it runs | What it does |
| --- | --- | --- |
| [@slimflux/video-server](packages/server/README.md) | Node.js or a Docker worker | Inspect video, encode HLS, encrypt fragments and write to local or object storage |
| [@slimflux/video-auth](packages/auth/README.md) | Server or compatible edge runtime | Issue signed sessions, check access and serve protected media and keys |
| [@slimflux/video-playback](packages/playback/README.md) | Browser | Attach hls.js or native HLS, renew sessions, select quality and report buffering |

## Quick start

See [100 GiB uploads, shell settings and framework imports](INTEGRATION.md) for streaming input, compression, Azure SAS, S3, R2, React and Next.js. The default cap applies to the source before compression.

The demo needs Node.js 22 or later and npm. It generates a short video, builds an encrypted stream and starts a loopback server. No cloud account or Redis instance is required.

```sh
git clone https://github.com/gunwanth/SlimFlux.git
cd SlimFlux
npm ci --include=optional
npm run build
npm run doctor
npm run demo
```

Open the **full private URL** printed in the terminal. Try Auto or select a quality, then seek across a segment boundary. Stop the server with Ctrl+C. To use your own file, run `npm run demo -- "path/to/video.mp4"`. See [examples](examples/README.md) for how local authentication works.

The server package installs FFmpeg and ffprobe through npm for Windows x64, macOS x64/ARM64 and Linux x64/ARM64. Windows on ARM uses x64 emulation. For other systems or custom builds, see [runtime configuration](packages/server/README.md#runtime-and-installation).

## System design

```mermaid
flowchart TD
  App["Application · uploads, identity and permissions"]
  App -->|Stage video and assign asset UUID| Input["Private input file"]
  App -->|Optional background job| Queue["Redis + BullMQ"]
  Queue -->|Asset UUID| Worker["Docker worker"]
  Worker --> Encoder
  Input --> Encoder["video-server · ffprobe + FFmpeg"]
  Encoder -->|Playlists and fMP4 fragments| Store["Private filesystem, Azure Blob, S3 or R2"]
  Encoder -->|Optional AES-128 key| Keys["Private key storage"]
  Player["video-playback · hls.js or native HLS"] -->|Request or renew session| App
  App -->|Signed viewer cookie and manifest path| Player
  Player -->|GET playlists, fragments and keys| Gateway["video-auth · verify session and entitlement"]
  Gateway -->|Authorized media request| Store
  Gateway -->|Authorized key request| Keys
  Gateway -->|Media or key response| Player
```

### 1. Encode and publish

The application stages a completed file and assigns an immutable asset UUID. Call `processVideo` directly or submit the UUID to the [background worker](deploy/README.md). Redis tracks queue state and progress. Video bytes and AES keys stay outside the job payload.

FFprobe inspects the streams. FFmpeg generates H.264 video at 30 fps with optional AAC audio. The encoder selects up to five renditions from 240p through 1080p without upscaling. Four-second keyframes align the renditions. SlimFlux measures peak and average bandwidth from the finished fragments and publishes the master playlist last.

```js
import { local, processVideo } from '@slimflux/video-server'

const video = await processVideo({
  input: './clip.mp4',
  storage: local('./private-media')
})
console.log(video.assetId, video.manifest, video.levels)
```

This minimal example writes clear HLS. For **encrypted playback**, supply the key storage and URI callbacks shown in [the local server](examples/local.mjs). The worker example writes keys outside the media subtree. Never expose the entire worker output directory through a static file server.

### 2. Authorize delivery

Your application authenticates the viewer and checks access to the requested asset. The private handler issues an expiring HttpOnly cookie and checks the session and entitlement on each request. A UUID identifies a resource and grants no permission on its own.

Keep cloud credentials on the server. The Azure handler signs individual origin reads and keeps SAS URLs server-side. The AWS helpers support CloudFront cookies. The [Cloudflare Worker example](examples/worker.mjs) checks the viewer before reading the R2 cache. Live cloud deployments still require verification.

### 3. Play and adapt

Point the browser at the master playlist returned by your session endpoint. Each variant has an initialization file and numbered media fragments. The player renews the session at 75% of the remaining lifetime. Use `onBuffer` and `onQuality` to observe playback. See the [player example](packages/playback/README.md).

## Use the packages in another application

The alpha packages can be built locally. From the repository root run `npm run packages`. In the consuming project install the tarballs you need, adjusting the relative paths.

```sh
npm install ../SlimFlux/slimflux-video-server-0.1.0-alpha.0.tgz
npm install ../SlimFlux/slimflux-video-auth-0.1.0-alpha.0.tgz
npm install ../SlimFlux/slimflux-video-playback-0.1.0-alpha.0.tgz hls.js@1
```

Cloud adapters and BullMQ use optional peers. See [all ten import paths](API.md) for the dependencies needed by each adapter.

## Development and testing

| Command | What it checks |
| --- | --- |
| `npm test` | Build, viewer permissions, storage behavior and encrypted HLS decryption |
| `npm run check-media` | Generate a temporary video and check decoded frame counts, audio and output size |
| `npm run eval` | Loopback uploads, retrieval integrity and encoding times at three resolutions |
| `npm run browser` | Chrome playback, seeking, quality selection and session renewal |
| `npm run check-abr` | Five bitrate levels and automatic quality selection |
| `npm run check-congestion` | Downgrade timing, stalls, dropped frames and SSIM |
| `npm run check-pack` | Clean consumer installation and imports after `npm run packages` |

Browser tests need Chrome. Tests generate their own media in temporary directories. Local reports under `results/` are ignored by Git.

## License

[MIT](LICENSE) covers SlimFlux source code. Third-party tools retain their own licenses. The separately installed [FFmpeg and ffprobe builds](https://github.com/seansongx/ffmpeg-npm) are GPL-3.0-or-later. Review the [FFmpeg license information](https://ffmpeg.org/legal.html) before distributing binaries or Docker images.
