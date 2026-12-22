# Dependency injection and release health

**0.1.0-alpha.0 · Windows x64 · 17 December 2026**

Use the local archives for a controlled alpha. Hold the stable release until the deployment checks in [production readiness](PRODUCTION.md) have passed. This assessment covers the local workspace and public dependency metadata. No package was published.

## Local release registry

[tokens.json](../tokens.json) contains public release settings only. The package map holds maximum compressed bytes per workspace. The packer validates the project name, three manifests, shared prerelease version and alpha channel. Independent ceilings prevent a configuration change from increasing the permitted sizes. Never add a credential, playback token or signing key.

Run from the workspace root with Node 22 and the locked dependencies installed.

```sh
npm run packages
node scripts/registry.mjs check
npm run check-pack
node scripts/registry.mjs serve
```

The packer writes results/release/registry.json with manifests, exports, peer requirements, tarball names, sizes, spare bytes and SHA-512 digests. The server checks the archives against the local receipt and catalog before loading a snapshot in memory. Rebuild and restart after edits. Local receipts detect drift and provide no independent publisher authentication.

The read-only registry binds to IPv4 loopback port 4873. Other local processes can read it. Stop it with Ctrl+C. To try it in an empty consumer directory, add this line to that directory’s .npmrc only.

```ini
@slimflux:registry=http://127.0.0.1:4873/
```

```sh
npm install --ignore-scripts --include=optional @slimflux/video-server@alpha @slimflux/video-auth@alpha @slimflux/video-playback@alpha
```

External dependencies still use the consumer’s default registry. Keep loopback URLs out of production lockfiles. The consumer check uses a fresh npm cache for the three local archives, verifies byte equality and tests rejected writes. Only alpha is advertised. This does not configure public npm publishing or prevent a manual publish with the wrong tag.

See the [local hardware, shared volume, Redis and edge evaluations](EVALS.md#local-infrastructure-checks) for measurements and limitations.

## Bottleneck review

| Area | Verified behavior and remaining work |
| --- | --- |
| Encoding | batchSize defaults to 1. Shared decoding is opt-in up to 5. FFmpeg defaults to software x264, two threads, one filter thread and 30 fps CFR. Error-only logging and xerror reduce stderr volume. execFile still buffers output. Benchmark alternative frame rates, resource limits and hardware on worker hosts before changing these defaults. |
| Publication | Concurrent media writes drain before cleanup. Variant playlists follow their media, and the master follows all variants. Azure uses a conditional one-call upload through 2 MiB. Larger blocks, S3 multipart parts, encryption and rate calculations remain sequential. Test with live providers. |
| Gateway | Local media streams from disk. The signed proxy receives client cancellation. Realpath checks, per-object ACL, private no-store and server-side signatures remain intentional. Measure bandwidth at the gateway and verify a private CDN origin before moving authorization to the edge. |
| Admission | Both guards reserve pending requests against the failure budget. A shared identity can hit 429 at ten pending requests. A full local map can return 503. Use trusted client identities and size limits from observed traffic. Redis uses EVALSHA with an EVAL retry only for NOSCRIPT. |
| Sessions | Separate asset cookies allow simultaneous videos. Returning to a visible tab triggers overdue renewal. Browser cookie/header limits still apply. Explicit 401, 403 and 429 stop playback. No automatic retry after denial. |
| Upload recovery | Status polls retry a busy lock for about one second. Writers remain exclusive. Stale locks need operator review after stopping writers. Keep per-chunk sync for durability. Scratch output now respects stagingRoot. Upload reservations remain process-local. Workers can opt into Redis volume admission. |

Run `node evals/storage-concurrency.mjs` for a 24-second 240p source, nine objects and 50 ms simulated latency per write. A Windows run measured 562, 403, 269 and 200 ms at concurrency 1, 2, 4 and 8 respectively. Only seven media objects were available in parallel. The measurement starts at the first put and excludes encoding. Object names, total output bytes and playlist ordering were checked. This is a synthetic sample.

## Public release gates

### GitHub OIDC

Pushing a version tag matching `v*.*.*` starts the [release workflow](../.github/workflows/release.yml). The tag must match `v` plus the version in tokens.json. The workflow checks repository policy, audits dependencies, runs Linux builds alongside Windows and both macOS architectures and simulates publishing all three packages on Linux. Tag pushes always skip the publishing job and receive no OIDC write permission.

For a manual validation, keep `dry_run` enabled. Locally, run `node scripts/dependency-age.mjs`, `npm run packages` and `node scripts/publish.mjs --dry-run` with registry access.

The read-only Linux build dry-runs the three packages, then uploads only their tarballs for two days. The job passes the artifact ID and a SHA-512 digest covering the commit, run ID, version, tag, package names and archive hashes through job outputs. The publisher downloads that ID and verifies the exact file set, size limits and digest before contacting npm. If approval arrives after expiry, rerun validation and review the fresh build. A digest protects the handoff. A compromised builder could change both the bytes and the digest.

The publisher checks out only release scripts and manifests. It verifies the npm CLI archive against the SHA-512 pin in `scripts/dependency-age.mjs` before extracting it. It runs no workspace installation, build or package lifecycle scripts.

The live job requires an explicit false input, an alpha tag matching `v` plus the version in tokens.json, a commit reachable from origin/main, and reviewer approval in the GitHub environment `npm-release`. Limit environment deployments to tags matching `v*.*.*-alpha.*`. Only this job requests `id-token: write`. Use the pinned Node and npm versions from the workflow. Never add an npm token.

[npm trust](https://docs.npmjs.com/cli/v11/commands/npm-trust/) requires each package to exist first. Treat first publication as a separate owner-approved operation. Once each name exists, an authenticated owner can configure the following bindings with npm 11.21.3. Complete two-factor verification directly in npm. Append `--dry-run` to preview any binding.

```sh
npm trust github @slimflux/video-auth --repo gunwanth/SlimFlux --file release.yml --env npm-release --allow-publish
npm trust github @slimflux/video-playback --repo gunwanth/SlimFlux --file release.yml --env npm-release --allow-publish
npm trust github @slimflux/video-server --repo gunwanth/SlimFlux --file release.yml --env npm-release --allow-publish
```

Verify each binding with `npm trust list <package>`. A dry run cannot verify the OIDC exchange. Keep live dispatch disabled until all bindings are confirmed and the workflow is on the default branch.

### Interrupted releases

Rerun the same approved tag. Before publishing anything the script checks every version at the public npm registry. A missing version (HTTP 404) is eligible. An existing version must match the package name, version and SHA-512 digest exactly and is skipped. Other registry errors or mismatches stop the run. If a digest differs, investigate the build and use a new reviewed version where necessary. Retry never overwrites an existing version or moves an existing distribution tag.

The guard requires all eleven exports, including the optional Redis adapter. Follow [the policy change procedure](../SECURITY.md) before changing an export set.

Run the index guard before committing. Verify that the package README links resolve on the public release revision. Confirm scope ownership, require explicit alpha tagging and provenance, and verify all four CI targets on the same commit. A runner allocation failure leaves that platform unverified until a successful rerun. The root npm test command runs a subset. Use the complete suite below.

## What consumers install

| Package | Required npm dependencies | Optional peers | Archive | Archive limit |
| --- | ---: | ---: | ---: | ---: |
| @slimflux/video-auth | 0 | 4 | 13,953 B | 18 KiB |
| @slimflux/video-playback | 0 | 1 | 5,098 B | 8 KiB |
| @slimflux/video-server | 2 | 3 | 17,618 B | 20 KiB |

The server archive has 2,862 bytes of headroom. Its separately installed Windows FFmpeg and FFprobe executables total 210,644,992 bytes, about 200.9 MiB. Keep the server package on processing hosts. The private workspace also installs BullMQ for the deployed worker. Applications using only local encoding can omit that peer. The toolchain and provider clients used for development stay out of the archives.

## Adapter boundaries

| Boundary | Application supplies | Default behavior |
| --- | --- | --- |
| Server | Storage.put, optional transaction begin, encryption callbacks and optional ffmpeg and ffprobe paths | Each binary wrapper loads on first use if no explicit or environment path exists. Supplying paths avoids initialization, while normal npm installation still includes the binaries. |
| Providers | Azure and S3 clients, queue connection and processor | Separate subpath imports keep provider clients out of the core. CloudFront loads its signer when configured. |
| Authorization | Viewer identification, entitlement checks, key and object readers, guard and optional transport | The host retains credentials and controls access. |
| Playback | Session refresh, optional PlaybackAdapter and event handlers | The injected engine takes priority. Otherwise the player uses native HLS or loads hls.js as needed. |

To use an existing browser player, implement the following boundary. The application provides `createHostPlayer` and `refreshSession`.

```ts
import { mount, type PlaybackAdapter } from "@slimflux/video-playback";

const adapter: PlaybackAdapter = (context) => {
  const player = createHostPlayer({
    video: context.video,
    manifest: context.manifest,
    validateUrl: context.validateUrl,
    onQuality: context.onQuality,
    onError: context.onError,
    bufferSeconds: context.bufferSeconds,
  });
  return {
    levels: () => player.heights(),
    quality: (index) => player.select(index),
    destroy: () => player.dispose(),
  };
};

const handle = await mount(video, { refresh: refreshSession, adapter });
```

The host player must call validateUrl before each credentialed playlist, segment and key request. Send HTTP status as the second argument to onError so 401, 403 and 429 close the session. Support quality index -1 for automatic selection. Call handle.destroy() on unmount. Some bundlers resolve dynamic imports during compilation, so check hls.js resolution in your application build.

## Security evidence

- **npm** reported zero known vulnerabilities for the complete lockfile and the production-only audit. Registry signatures verified for 135 packages and provenance attestations verified for 32. Signatures and checksums verify identity and consistency within their trust model. They cannot establish that a package is free of defects.
- **[Socket Firewall Free](https://docs.socket.dev/docs/socket-firewall-free)** v1.16.1 completed an isolated cold install with lifecycle scripts disabled. npm added 138 packages and the firewall reported no block. Coverage depends on network requests for this platform. The Socket score API returned 401. No authenticated project score was obtained.
- **[Snyk](https://snyk.io/blog/snyk-advisor-security-database/)** returned no public page for any of the three SlimFlux packages. Public version pages listed no direct advisories for the two wrappers, two Windows platform packages and six distinct optional peers checked. Public package health was [91/100 for BullMQ](https://security.snyk.io/package/npm/bullmq) and [95/100 for hls.js](https://security.snyk.io/package/npm/hls.js). These ratings include nonsecurity factors and apply to the dependencies only. No authenticated Snyk project scan ran.
- **Native media** uses [FFmpeg](https://security.snyk.io/package/npm/@seankit%2Fffmpeg/9.0.2) and [FFprobe](https://security.snyk.io/package/npm/@seankit%2Fffprobe/9.0.2) wrappers pinned to 9.0.2. Both binary hashes matched the installed manifests and the platform package integrity values matched the lockfile. Review the [upstream 9.0.3 release](https://ffmpeg.org/download.html) and [security notices](https://ffmpeg.org/security.html) separately. Isolate untrusted encoding jobs. The wrappers and binaries carry their own GPL licensing.
- **Dependency maintenance** moved the workspace worker to BullMQ 6.9.0 and cron-parser 5.10.7 for GHSA-r9w7-75q6-r884. The worker installs ioredis explicitly because BullMQ 6 makes the Redis driver optional. The queue peer change requires a new server release for registry consumers. BullMQ still includes deprecated node-abort-controller 3.1.1.

## Reproduction

Run the first group locally with a populated workspace. The audit commands contact the configured npm registry.

```sh
npm run packages
node scripts/lean.mjs
node scripts/cycles.mjs
node --test tests/adapters.test.mjs tests/guard.test.mjs tests/production.test.mjs tests/private.test.mjs tests/sdk.test.mjs
npm run check-pack
npm run browser
node scripts/loads.mjs
npm audit --omit=dev
npm audit
npm audit signatures
```

The local run passed 48 tests and eleven installed entry points across ESM, CommonJS and TypeScript. Check the same revision on all supported runners, validate private origins with live test identities, test full-size staging and confirm cross-host queue recovery before a stable release. Keep release credentials outside the repository.
