import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshWebsite } from '../scripts/refresh-website.mjs';

const origin = 'https://slimflux.slimflux.workers.dev';
const before = { siteOrigin: origin, worker: 'slimflux', builtAt: '2026-12-26T00:00:00Z', version: '0.1.0-alpha.2' };
const after = { ...before, builtAt: '2026-12-26T00:01:00Z', version: '1.0.1-alpha.2' };
function mock(markers, hookStatus = 200) {
 let index = 0;
 return async url => {
  if (url.startsWith('https://registry.npmjs.org/')) {
   const [, name, version] = url.match(/%2f([^/]+)\/(.+)$/);
   return Response.json({ name: '@slimflux/' + name, version });
  }
  if (new URL(url).origin === origin) return Response.json(markers[Math.min(index++, markers.length - 1)]);
  return new Response('', { status: hookStatus });
 };
}
const base = { hook: 'https://deploy.example.test/hook', wait: async () => {}, attempts: 2, log: () => {} };
test('published release requires a fresh matching build on the new Worker', async () => {
 const result = await refreshWebsite({ ...base, tag: 'v1.0.1-alpha.2', action: 'published', request: mock([before,after]) });
 assert.equal(result.version, '1.0.1-alpha.2');
});
test('an accepted hook without a new build fails', async () => {
 await assert.rejects(refreshWebsite({ ...base, request: mock([before]) }), /no matching new/);
});
test('a build with the wrong version fails', async () => {
 await assert.rejects(refreshWebsite({ ...base, tag: 'v1.0.1-alpha.2', action: 'published',
  request: mock([before,{...after,version:before.version}]) }), /no matching new/);
});
test('a marker from the old Worker is rejected', async () => {
 await assert.rejects(refreshWebsite({ ...base, request: mock([{...before,worker:'slumflux'}]) }), /unexpected target/);
});
test('hook errors are reported without including its URL', async () => {
 await assert.rejects(refreshWebsite({ ...base, request: mock([before],403) }), /^Error: Deployment request failed with HTTP 403$/);
});
