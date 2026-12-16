# @slimflux/video-playback

Attach adaptive HLS to an HTML video element and renew private playback sessions in the background. [Workspace setup](https://github.com/gunwanth/SlimFlux#quick-start) · [Browser demo](https://github.com/gunwanth/SlimFlux/blob/main/examples/index.html)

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
