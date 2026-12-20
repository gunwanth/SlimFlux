# SlimFlux security

Report suspected vulnerabilities through [GitHub private reporting](https://github.com/gunwanth/SlimFlux/security/advisories/new). Never post credentials, signed media URLs, or real customer clips in issues. Revoke any exposed token immediately.

## Reviewing changes

Review the diff before approving a fork workflow, especially workflow YAML, build configuration, dependencies, lockfiles, and executable code. A workflow edit can change its own isolation. Do not supply secrets to pull requests. Check the CodeQL and dependency review results before merging.

The guard reads the Git index or a specified commit. It checks file types, workspace manifests, npm registry URLs and SHA512 metadata, plus selected credential and execution patterns. These heuristics can miss malicious code and flag legitimate code. For an intentional policy change, update the guard on its own first. Pull requests use the base revision's policy.

On a trusted clone run `node scripts/install-hooks.mjs` to install local pre-commit and pre-push checks. Refresh this snapshot after reviewing guard updates. Git hooks can be bypassed and do not follow a clone. To check the index manually run `npm run guard`.

## Dependency hold and release approval

Run `node scripts/dependency-age.mjs` before installing from a changed lockfile. CI requires 72 elapsed hours since npm published each locked external version, including transitive, development and optional platform dependencies, plus the release CLI. A missing timestamp, unavailable metadata, or mismatched identity, tarball URL or digest blocks validation. Retry after the printed UTC deadline or when registry access recovers. Age alone cannot establish safety.

PR validation uses the base revision's checker. When first introducing it, the bootstrap path permits only unchanged manifests and lockfile. Local npm commands and downstream SDK consumers do not automatically inherit this repository policy.

Review the [release handoff](docs/RELEASE.md) before approving the `npm-release` environment. Configure GitHub separately to require owner review on workflow changes, restrict release tag creation and updates, and limit allowed actions. Add an independent reviewer before disabling self-approval and administrator bypass so the sole maintainer retains a release path.

## Network and release boundaries

The isolated job fetches dependencies online from manifests with lifecycle scripts disabled. It then runs the SDK build, tests, media check and packaging in a new unprivileged Linux container with external networking disabled. Only the temporary project directory is mounted. The full cross-platform jobs run on main with network access. Neither workflow publishes packages.

Use `npm ci --ignore-scripts --include=optional`, then `npm run packages` and `npm run check-pack`. The first packaging step stages archives and checks file lists against SDK entry points. The consumer test checks local SHA512 receipts before installing. These receipts detect changes between steps, not a compromised build host. Inspect the actual tarballs before publishing. Direct npm commands can bypass these checks.

The lockfile pins patched semver for BullMQ and esbuild for tsup through root overrides. Revisit these when upgrading. Overrides apply to this checkout and worker build. Consumers manage their own peer dependencies.

CI isolation does not firewall a developer machine, the deployed worker or an SDK consumer. Restrict production network destinations and storage permissions at deployment time. Never expose signing keys to the browser.
