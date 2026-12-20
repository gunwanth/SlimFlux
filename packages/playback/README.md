# @slimflux/video-playback

**0.1.0-alpha.2** · Adaptive HLS with session renewal and bounded retries. At low bandwidth, buffered video can delay a visible quality change beyond 8 seconds.

## Install and play

```sh
npm install @slimflux/video-playback hls.js@^1.7.5
```

Node.js 22+ tooling. Install hls.js for MediaSource. Native HLS can omit it. Keep credentials server-side.

```html
<video id="movie" controls playsinline preload="metadata"></video>
```

Save as `player.js` in your bundled frontend.

```js
import { mount } from '@slimflux/video-playback'

export function startPlayer(video, assetId, signal) {
  return mount(video, {
    signal,
    abr: { strategy: "balanced", maxHeight: 1080 },
    retry: { attempts: 3, backoff: "exponential" },
    onMetrics: console.log,
    async refresh() {
      const response = await fetch('/session/' + encodeURIComponent(assetId), {
        method: 'POST',
        credentials: 'same-origin', signal
      })
      if (!response.ok) throw new Error('Session request failed: ' + response.status)
      return response.json()
    },
    bufferSeconds: 12,
    onQuality: index => console.log('Active level', index),
    onBuffer: ({ state, bufferedSeconds, waitMs, droppedFrames }) =>
      console.log(state, bufferedSeconds, waitMs, droppedFrames),
    onError: error => console.error('Playback failed', error)
  })
}
```

Call `await startPlayer(video, assetId)` with the encoder UUID.

## Session endpoint

On each `POST /session/{assetId}`, authorize the viewer, set a private cookie and return this shape.

```ts
import type { Session } from '@slimflux/video-playback'

export function session(assetId: string, expiresAt: number): Session {
  return { manifest: '/' + assetId + '/master.m3u8', expiresAt }
}
```

Keep the resolved playlist URL identical. Renew cookies at the same URL. `expiresAt` is Unix milliseconds with at least 500 ms remaining. Renewal runs at 75% of the remaining lifetime and failure destroys the player.

Prefer same-origin HTTPS (HTTP on loopback). For cross-origin media use exact HTTPS origins in `allowedOrigins`, credentialed CORS and cookies valid for the media host.

## Quality selection

After playlist load, pass a level index to `quality`.

```js
export function select720p(player) {
  const heights = player.levels()
  if (!heights.length) return
  const index = heights.indexOf(720)
  player.quality(index) // -1 restores automatic bitrate selection
}
```

Native HLS returns no levels and manages quality itself.

## React and Next.js

Use a client component and abort pending mounts on teardown.

```jsx
'use client'
import { useEffect, useRef } from 'react'
import { startPlayer } from './player.js'

export function Video({ assetId }) {
  const ref = useRef(null)
  useEffect(() => {
    const controller = new AbortController()
    startPlayer(ref.current, assetId, controller.signal).catch(error => {
      if (!controller.signal.aborted) console.error(error)
    })
    return () => controller.abort()
  }, [assetId])

  return <video key={assetId} ref={ref} controls playsInline />
}
```

## API

`mount(video, options)` returns a promise for `{ levels, quality, destroy }`. Destroy or abort before remounting.

| Option | Contract |
| --- | --- |
| `refresh` | Required async session provider |
| `signal` | AbortSignal for disposal |
| `native` | Prefer native with true, require hls.js with false |
| `abr` | hls.js balanced or conservative strategy and maximum automatic height |
| `retry` | hls.js retry count 0–10 per request, linear or exponential backoff |
| `bufferSeconds` | hls.js forward target 4–120, default 12 |
| `onMetrics` | Mount-to-playing startupMs, cumulative droppedFrames, rebufferRatio and level |
| `onQuality` / `onBuffer` | Level index / startup, buffering and playing events |
| `adapter` | Custom engine overriding native and hls.js. Use validateUrl before sending credentials for every request. |

Types include Session, PlayerOptions, PlaybackMetrics, BufferSignal, PlaybackAdapter and PlaybackEngine. CommonJS supports `require('@slimflux/video-playback')`.

## Troubleshooting

- 403 on session creation — check login, origin, entitlement and UUID.
- Stalls — inspect playlists, initialization, fragments and AES keys. hls.js stops on 401, 403 or 429. Restore permission or wait for Retry-After before remounting.
- Unavailable quality — check levels and the configured cap.

[Integration guide](https://github.com/gunwanth/SlimFlux/blob/main/docs/INTEGRATION.md) · MIT
