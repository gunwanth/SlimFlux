# Examples

Run these from the project root after `npm ci` and `npm run build`.

## Encrypted local playback

```sh
npm run demo
npm run demo -- "path/to/clip.mp4"
```

Choose one command. The first generates a temporary video with audio. The second accepts a local file. Open the full loopback URL printed by [local.mjs](local.mjs) in your browser. Opening [index.html](index.html) directly skips the local server and cannot issue a playback session.

The page removes the temporary bearer credential from the address bar. Reopen the original link to reload. Anyone with the link on this machine can obtain playback access while the process runs. Stop the server with Ctrl+C to clean up. Keep this example on loopback.

## Private delivery

[worker.mjs](worker.mjs) is a Cloudflare Worker example for authorized media reads from a private R2 binding. It checks the viewer cookie before accessing the edge cache. Configure the MEDIA binding and VOD_SECRET_HEX secret. Supply the session and key endpoints separately. The [Docker worker](../deploy/README.md) runs encoding jobs and has a different role.
