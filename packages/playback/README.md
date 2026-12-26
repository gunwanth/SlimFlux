# @slimflux/video-playback

**0.1.0-alpha.3** · Adaptive HLS with session renewal, boundary-aligned level switches and bounded retries.

## Install and play

```sh
npm install @slimflux/video-playback hls.js@^1.7.5
```

Node.js 22+ tooling. Install `hls.js` for MediaSource; native HLS can omit it. Keep credentials server-side.

```js
import { mount } from '@slimflux/video-playback'

export function startPlayer(video, assetId, signal) {
  return mount(video, {
    signal,
    bufferSeconds: 4,
    abr: { strategy: 'balanced', maxHeight: 1080 },
    retry: { attempts: 3, backoff: 'exponential' },
    async refresh() {
      const res = await fetch('/session/' + encodeURIComponent(assetId), {
        method: 'POST', credentials: 'same-origin', signal
      })
      if (!res.ok) throw new Error('Session failed: ' + res.status)
      return res.json()
    },
    onQuality: i => console.log('Level', i),
    onBuffer: console.log,
    onMetrics: console.log,
    onError: console.error
  })
}
```

## Session and quality

`POST /session/{assetId}` must authorize the viewer, set a private cookie and return `{ manifest: '/' + assetId + '/master.m3u8', expiresAt }` (`expiresAt` in Unix ms, >= 500 ms remaining). Keep `manifest` stable; renewal runs at 75% TTL and failure closes the player. For cross-origin media pass exact HTTPS `allowedOrigins` with credentialed CORS.

```js
const heights = player.levels()
player.quality(heights.indexOf(720)) // -1 restores Auto
```

In React/Next.js client components, pass an `AbortController` signal to `mount` and abort on unmount. Native HLS returns no levels.

## API

`mount(video, options)` returns `Promise<{ levels, quality, destroy }>`. Destroy or abort before remounting.

| Option | Contract |
| --- | --- |
| `refresh` | Required async session provider |
| `signal` | AbortSignal for disposal |
| `native` | Prefer native (`true`) or require hls.js (`false`) |
| `abr` | `balanced` or `conservative` strategy and `maxHeight` |
| `retry` | hls.js retry count 0–10 per request, `linear` or `exponential` |
| `bufferSeconds` | hls.js forward target 4–120 s, default 4 |
| `onMetrics` | `startupMs`, `droppedFrames`, `rebufferRatio`, `level` |
| `onQuality` / `onBuffer` | Level index / `startup`, `buffering`, `playing` events |
| `adapter` | Custom engine; call `validateUrl` before sending credentials |

Types: `Session`, `PlayerOptions`, `PlaybackMetrics`, `BufferSignal`, `PlaybackAdapter`, `PlaybackEngine`. Supports ESM and CommonJS.

## Troubleshooting

- **403**: check login, origin, entitlement and UUID.
- **Stalls / denial**: hls.js stops on 401, 403 or 429; reauthorize or respect `Retry-After` before remounting.
- **QUALITY_UNAVAILABLE**: check `levels()` and `maxHeight`.

[Integration guide](https://github.com/gunwanth/SlimFlux/blob/main/docs/INTEGRATION.md) · MIT
