# @slimflux/video-playback

Mount an adaptive video with native HLS or an injected adapter. Install hls.js 1.x for Media Source playback. [Framework integration](https://github.com/gunwanth/SlimFlux/blob/main/docs/INTEGRATION.md)

Use same-origin HTTPS or loopback HTTP. List trusted CDN origins in `allowedOrigins` and configure credentialed CORS. Enforce trusted origins and CSP for redirects and native HLS. For 401, 403 or 429 the hls.js player stops. Honor Retry-After before restarting.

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

The session endpoint sets a cookie and returns a stable manifest URL and expiresAt in Unix milliseconds (at least 500 ms remaining). Renewal starts at 75% of the remaining lifetime.

Use player.levels() after metadata loads and player.quality(index) or -1 for automatic quality. Set bufferSeconds to 4–120 (default 12). Native HLS manages quality and buffering itself. The onBuffer callback reports waits and frame drops locally. Call player.destroy() at teardown.
