# @slimflux/video-server

Node 22+ · ESM and CommonJS · MIT. Install with optional dependencies enabled. The FFmpeg and ffprobe 9.0.2 binaries from [@seankit](https://github.com/seansongx/ffmpeg-npm) are GPL-3.0-or-later. Keep them external to bundlers.

```js
import { processVideo, local, doctor } from '@slimflux/video-server'
await doctor()
const result = await processVideo({input:'source.mp4',storage:local('./private')})
console.log(result.manifest)
```

This produces clear HLS. Isolate FFmpeg, use private storage and supply encryption.save and encryption.uri for AES-128. Keep keys separate. Intel Quick Sync is opt-in with `encoder: "h264_qsv"` and no crf.

[API and configuration](https://github.com/gunwanth/SlimFlux/blob/main/docs/API.md)
