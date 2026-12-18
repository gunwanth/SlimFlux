# @slimflux/video-playback

Play adaptive HLS in a browser using a standard `<video>` element. The player renews private sessions, reports buffering and lets viewers switch between automatic and manual quality when the playback engine supports it.

[Session endpoint](#session-endpoint) · [Quality selection](#quality-selection) · [React and Next.js](#react-and-nextjs) · [API](#api) · [Troubleshooting](#troubleshooting)

## Install and play

```sh
npm install @slimflux/video-playback@alpha hls.js@^1.7.5
```

Use Node.js 22+ for project tooling and a browser with Media Source Extensions or native HLS. Install the optional `hls.js` peer for the default cross-browser setup. The package exports ESM, CommonJS and TypeScript declarations from **one entry point**, `@slimflux/video-playback`. Its only runtime export is `mount`.

You need an HLS master playlist and an endpoint that returns a session. [video-server](https://www.npmjs.com/package/@slimflux/video-server) generates the playlist. [video-auth](https://www.npmjs.com/package/@slimflux/video-auth) can serve the endpoint. You can also use your own backend. Keep storage credentials, signing secrets and key lookup code on the server.

Add a video element to your page.

```html
<video id="movie" controls playsinline preload="metadata"></video>
```

Save the following as `player.js` in your frontend project. Use a bundler that resolves npm imports.

```js
import { mount } from '@slimflux/video-playback'

export function startPlayer(video, assetId) {
  return mount(video, {
    async refresh() {
      const response = await fetch('/session/' + encodeURIComponent(assetId), {
        method: 'POST',
        credentials: 'same-origin'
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

For a plain JavaScript page, pass the UUID returned by the encoder. This example reads it from `?asset=<uuid>`. Run after the video element is in the DOM.

```js
import { startPlayer } from './player.js'

const video = document.querySelector('#movie')
const assetId = new URLSearchParams(location.search).get('asset')
if (!video || !assetId) throw new Error('Missing video element or asset ID')
const player = await startPlayer(video, assetId)
window.addEventListener('pagehide', () => player.destroy(), { once: true })
```

Press Play using the video controls. `mount` prepares the player and returns a promise. Catch a rejected promise in your application as well as handling later errors through `onError`.

## Session endpoint

The first call to `refresh()` runs during mounting. The example expects `POST /session/{assetId}` to authorize the viewer, set a private cookie and return JSON matching this TypeScript type.

```ts
import type { Session } from '@slimflux/video-playback'

export function session(assetId: string, expiresAt: number): Session {
  return { manifest: '/' + assetId + '/master.m3u8', expiresAt }
}
```

- `manifest` is a relative or absolute HLS playlist URL. The resolved URL must stay identical across renewals. Renew the authorization cookie instead of rotating a query string.
- `expiresAt` is the server-issued expiry in Unix **milliseconds**, with at least 500 ms remaining. Renewal is scheduled at 75% of the remaining lifetime. Failed renewal destroys the player.
- Use the same HTTPS origin for the page, session, media and keys where possible. HTTP is accepted on loopback for local development.
- For a separate media host, explicitly set `allowedOrigins: ['https://media.example.com']`. Use exact HTTPS origins without paths or trailing slashes. Configure credentialed CORS and cookies on that host. An allowlist alone cannot make a host-only cookie cross domains.

## Quality selection

With hls.js, read `levels()` after the playlist loads. The array contains heights in pixels. Pass the **array index** to `quality`. This example selects 720p when available.

```js
export function select720p(player) {
  const heights = player.levels()
  if (!heights.length) return
  const index = heights.indexOf(720)
  player.quality(index) // -1 restores automatic bitrate selection
}
```

`quality(-1)` restores automatic selection. Native HLS manages quality itself, returns an empty level list and rejects manual selection. After switching assets, destroy the old player and mount a new one.

## React and Next.js

Use the same `player.js` helper above. In Next.js, put the component in a client module. In React, call `mount` after the ref is attached. The cleanup handles an async mount that finishes after unmount.

```jsx
'use client'
import { useEffect, useRef } from 'react'
import { startPlayer } from './player.js'

export function Video({ assetId }) {
  const ref = useRef(null)
  useEffect(() => {
    let disposed = false
    let player
    startPlayer(ref.current, assetId).then(instance => {
      if (disposed) instance.destroy()
      else player = instance
    }).catch(error => {
      if (!disposed) console.error(error)
    })
    return () => {
      disposed = true
      player?.destroy()
    }
  }, [assetId])

  return <video key={assetId} ref={ref} controls playsInline />
}
```

## API

`mount(video, options)` resolves to `{ levels, quality, destroy }`. Call `destroy()` to stop renewal, release the engine, detach listeners and clear the video source.

| Option | What to supply |
| --- | --- |
| `refresh` | Required function returning `Promise<Session>` |
| `bufferSeconds` | Integer from 4 to 120, default 12. Forward buffer target for hls.js. |
| `native` | `true` prefers native HLS when supported. `false` requires hls.js unless an adapter is provided. By default the player prefers hls.js when MediaSource is available. |
| `allowedOrigins` | Additional trusted HTTPS media origins for credentialed requests |
| `onQuality` | Receives the active level index |
| `onBuffer` | Receives `startup`, `buffering` or `playing` signals, position and buffered time in seconds, wait duration in milliseconds and optional cumulative dropped frames |
| `onError` | Handles runtime failures, including denied media and failed renewal |
| `adapter` | Optional custom engine factory. Takes precedence over native HLS and hls.js. |

A custom adapter receives `video`, `manifest`, `bufferSeconds`, `validateUrl`, `onQuality` and `onError`. Validate every playlist, fragment and key URL before sending credentials. Return an engine implementing `destroy()`, `levels()` and `quality(index)`. Forward HTTP status codes through `onError(error, status)`.

TypeScript exports are `PlayerOptions`, `Session`, `BufferSignal`, `PlaybackAdapter` and `PlaybackEngine`. CommonJS bundlers can use `const { mount } = require('@slimflux/video-playback')`. Invoke it only in a browser.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| First session returns 403 | Confirm login, same-origin POST, asset UUID and viewer entitlement. |
| Playlist loads but playback stalls | Check the rendition, init segment, fragment and key requests in browser network tools. |
| Expired or changed session | Compare the resolved URL and confirm milliseconds instead of seconds. |
| Unavailable quality | Wait for levels and use an integer index. Check whether native HLS is active. |
| HTTP 401, 403 or 429 during hls.js playback | The player stops. Restore access or honor the retry delay before remounting. |
| HLS unavailable | Verify browser support and install the hls.js peer for browsers without native playback. |

[Integration guide](https://github.com/gunwanth/SlimFlux/blob/main/docs/INTEGRATION.md) · [API reference](https://github.com/gunwanth/SlimFlux/blob/main/docs/API.md) · MIT
