import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const origin = 'https://slimflux.slimflux.workers.dev';
const markerUrl = origin + '/build-info.json';

export async function refreshWebsite({
  hook, tag = '', action = '', request = fetch, wait = delay,
  attempts = 60, interval = 10000, log = console.log
}) {
  if (!hook) throw Error('SLIMFLUX_SITE_DEPLOY_HOOK is missing.');
  if (new URL(hook).protocol !== 'https:') throw Error('Deploy hook must use HTTPS.');
  if (['published', 'edited'].includes(action)) {
    if (!/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag)) throw Error('Unsupported release tag.');
    const version = tag.slice(1);
    for (let attempt = 0; attempt < 15; attempt++) {
      const ready = await Promise.all(['video-server','video-auth','video-playback'].map(async name => {
        try {
          const response = await request('https://registry.npmjs.org/@slimflux%2f' + name + '/' + version,
            { signal: AbortSignal.timeout(10000) });
          if (!response.ok) return false;
          const info = await response.json();
          return info.version === version && info.name === '@slimflux/' + name;
        } catch { return false; }
      }));
      if (ready.every(Boolean)) break;
      if (attempt === 14) throw Error('npm publication incomplete. Publish all three SDK packages before retrying.');
      await wait(60000);
    }
  }

  async function readMarker() {
    const response = await request(markerUrl + '?verify=' + Date.now(), {
      headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw Error('New website build marker is unavailable.');
    const marker = await response.json();
    if (marker.siteOrigin !== origin || marker.worker !== 'slimflux' ||
        !Number.isFinite(Date.parse(marker.builtAt))) throw Error('New website build marker has an unexpected target.');
    return marker;
  }
  const before = await readMarker();
  let accepted;
  try {
    accepted = await request(hook, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000) });
  } catch { throw Error('Deployment hook request failed. Check the configured hook.'); }
  if (!accepted.ok) throw Error('Deployment request failed with HTTP ' + accepted.status);
  log('Build requested. Waiting for a fresh build at ' + origin);
  for (let attempt = 0; attempt < attempts; attempt++) {
    await wait(interval);
    try {
      const current = await readMarker();
      const versionMatches = action !== 'published' || current.version === tag.slice(1);
      if (Date.parse(current.builtAt) > Date.parse(before.builtAt) && versionMatches) {
        log('Verified fresh slimflux deployment, version ' + current.version + ', built ' + current.builtAt);
        return current;
      }
    } catch { /* Allow brief unavailability while a build deploys. */ }
  }
  throw Error('Hook accepted but no matching new slimflux build appeared. Check hook destination and Cloudflare build logs.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await refreshWebsite({
    hook: process.env.DEPLOY_HOOK, tag: process.env.RELEASE_TAG, action: process.env.ACTION
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
