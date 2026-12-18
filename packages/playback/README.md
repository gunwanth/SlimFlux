# @slimflux/video-playback

Use same-origin HTTPS manifests or loopback HTTP for development. For a trusted CDN pass exact origins in `allowedOrigins: ["https://media.example.com"]`. The player checks the manifest before mounting and validates HLS.js XHR destinations. Native HLS and redirects require server-side controls such as CSP and a trusted origin. Sessions must have at least 500 ms remaining. HLS.js 401, 403 and 429 errors stop playback. Honor Retry-After in the host application before starting a new session.

Attach adaptive HLS to an HTML video element and renew private playback sessions in the background. [Installation](https://github.com/gunwanth/SlimFlux#installation) · [Framework integration](https://github.com/gunwanth/SlimFlux/blob/main/docs/INTEGRATION.md)

## Browser integration

Pass onBuffer(signal) to mount to receive startup, buffering and playing events with position and bufferedSeconds in seconds, waitMs on recovery and cumulative droppedFrames when available. Pause and seek clear pending waits. The callback runs in the browser and does not send telemetry.

ESM for browsers and CommonJS for bundlers. Install hls.js 1.x for Media Source playback. Use native:true to prefer native HLS where supported.

```js
import { mount } from '@slimflux/video-playback'
// Supply the asset UUID from your application.
const assetId = document.querySelector('video').dataset.assetId
const player = await mount(document.querySelector('video'), {
  async refresh() {
    const response = await fetch('/session/' + assetId,{method:'POST'})
    if(!response.ok) throw Error('Access denied')
    return response.json()
  },
  onBuffer: ({ state, bufferedSeconds }) => console.log(state, bufferedSeconds),
  onError: console.error
})
```

The endpoint sets a credential cookie and returns a stable manifest URL and expiresAt in Unix milliseconds. Use same-origin URLs or configure credentialed CORS. The session renews at 75% of remaining time. Read player.levels() after metadata loads, select player.quality(index) or -1 for automatic quality, and call player.destroy() at teardown. Native playback delegates quality selection to the browser.

## Buffer target

Pass `bufferSeconds` to mount to set the hls.js forward buffer target. It defaults to 12 seconds and accepts integers from 4 through 120. Segment boundaries and network conditions affect the actual buffer. Native HLS manages its own buffer. Use onBuffer to measure waiting and browser frame drops on target devices.
