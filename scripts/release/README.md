# Cortex npm release gate

Everything needed to prove that the Cortex npm packages publish as **real,
self-contained tarballs** that run on Bun and Node 22+ without a TypeScript
loader, and the exact runbook for cutting `2.0.0-alpha.1`.

```
scripts/release/
  lib.ts                 staging, bundling, declaration emit, npm pack, smoke
  pack-and-smoke.ts      the gate: stage -> pack -> isolated install -> smoke
  test/release.test.ts   hermetic bun test (unit rules + full tarball smoke)
```

Nothing in this directory mutates the workspace. Packages are staged under
`/tmp/opencode/` and every manifest gap is reported, never silently patched.

## Run the gate

```bash
# requires bun >= 1.2, node >= 22, npm >= 10 on PATH
bun run scripts/release/pack-and-smoke.ts
```

Exit code 0 means all of the following held, on **both** Bun and Node
(`node --no-warnings`):

| Check | Detail |
| --- | --- |
| `cortex init` | creates identity, SQLite database and `scope:private`, JSON `success: true` |
| `cortex record` | writes signed evidence, JSON `evidenceId` |
| `cortex recall` | returns the recorded evidence, JSON `status: "ok"` |
| `cortex verify` | validates the Ed25519 audit chain, JSON `ok: true` |
| `cortex-mcp` (stdio) | answers `server/discover` with `protocolVersion: 2026-07-28` and `tools/list` with 8 tools |
| `@mocaos/cortex-client` | `createLocalCortex()` records and recalls inside the consumer project |
| `@mocaos/cortex-pi` | `createCortexExtension()` registers 6 tools and binds `session_start` |

The artifacts are written to `/tmp/opencode/cortex-pack-<runId>/`:

```
packages/<short>/            staged, publish-shaped package (what ships)
tarballs/*.tgz               real `npm pack` output
types/<short>/               declarations of bundled (not yet published) packages
report/report.{json,md}      sizes, SHA-256 digests, audit and smoke results
```

The consumer project lives in `/tmp/opencode/cortex-consumer-<runId>/`, outside
the monorepo, and is installed with:

```bash
npm install --offline --no-audit --no-fund --no-package-lock <the 5 tarballs>
```

`--offline` is deliberate: if a tarball needed anything that is not inside the
five tarballs, the install would fail instead of quietly reaching the registry.

## Run the tests

```bash
bun test scripts/release/test
```

Ten tests: manifest rewriting and auditing rules, bundled-dependency detection,
shebang rewrite + exec bit, `.d.ts` specifier rewriting, plus one end-to-end pass
that packs the five tarballs, installs them into an empty directory and runs the
CLI, MCP stdio server and consumer imports on both runtimes (~25 s).

## What "staging" changes

For each of the five packages the staged copy differs from the workspace
manifest in exactly these ways — which is also the list of edits the workspace
manifests still need before a real `npm publish`:

1. `src/**` is bundled to `dist/index.js` (+ `dist/cortex.js` / `dist/cortex-mcp.js`
   for bins) with `bun build --target node --format esm`; only published
   `@mocaos/*` siblings stay external, everything else is inlined.
2. `dist/**/*.d.ts` is emitted with `tsc --emitDeclarationOnly`; `.ts` import
   specifiers inside declarations are rewritten to `.js`.
3. Bin shebangs are normalised to `#!/usr/bin/env node` and the files are
   `0755` (npm then uses them from `node_modules/.bin`).
4. `"workspace:*"` becomes the exact `2.0.0-alpha.1`, `exports`/`types`/`bin`
   point at `dist/`, `files` is `["dist", "README.md", "LICENSE", …]`, and
   `repository`/`homepage`/`bugs`/`engines` are filled in.
5. `pi.extensions` points at `./dist/index.js` (not `./src/index.ts`).

The CLI additionally bundles `cortex-feeders`, `cortex-parsers`, `cortex-sync`,
`cortex-worker` and `cortex-inspector`, which are still unpublished. Their
declarations are vendored under `dist/vendor/` so the CLI's types do not
reference packages that are not on the registry. **Gap:** either publish those
workspace packages alongside the CLI, or keep bundling them deliberately.

## Prerelease runbook — `2.0.0-alpha.1`

Prerequisites: clean tree, green `bun run typecheck`, green `bun test`, the gate
above passing, and `npm login` for the `@mocaos` scope (`npm whoami`).

`dist-tag` is `alpha`: it must never move `latest`.

```bash
# 1. Version, once, in every workspace manifest this wave publishes:
#    packages/{core,mcp,sdk,cli}/package.json and packages/adapters/pi/package.json
#    -> "version": "2.0.0-alpha.1" (root package.json too, for reference)
#    (this gate asserts the version matches VERSION in scripts/release/lib.ts)

# 2. Run the gate on a clean checkout. Copy the tarball hashes into the release note.
bun run scripts/release/pack-and-smoke.ts

# 3. Publish in dependency order, from the staged directories the gate produced.
#    Publishing the staged dirs (not the sources) is what was smoke-tested:
RUN=/tmp/opencode/cortex-pack-<runId>
for pkg in core mcp sdk cli pi; do
  (cd "$RUN/packages/$pkg" && npm publish --tag alpha --access public --provenance)
done

# 4. Verify the registry actually serves what was packed.
mkdir -p /tmp/opencode/cortex-registry-check && cd /tmp/opencode/cortex-registry-check
npm init -y >/dev/null
npm install @mocaos/cortex@alpha @mocaos/cortex-client@alpha @mocaos/cortex-mcp@alpha @mocaos/cortex-pi@alpha
node --no-warnings node_modules/@mocaos/cortex/dist/cortex.js init --json --dir ./data
node --no-warnings node_modules/@mocaos/cortex/dist/cortex.js verify --json --dir ./data
npx --yes cortex-mcp --help
npm view @mocaos/cortex dist-tags

# 5. Tag the release.
git tag -s v2.0.0-alpha.1 -m "Cortex 2.0.0-alpha.1"
git push origin v2.0.0-alpha.1
```

Notes:

- Publish order matters: `core` first (everyone depends on it), then `mcp`,
  `client`, CLI, `pi`. `2.0.0-alpha.1` dependencies are exact, so a partial
  publish leaves later packages uninstallable until the earlier one lands.
- `--provenance` requires a public GitHub repo and `id-token: write` in CI.
- If a publish must be undone, prefer a new patch (`2.0.0-alpha.2`) over
  `npm unpublish`; alpha tarballs are cheap to leave installed.
- `dist-tags` must end at `alpha=2.0.0-alpha.1`; `latest` stays on v1 until the
  v2 GA decision.

## Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `npm install --offline` fails on a tarball | staged `dependencies` reference something outside the five tarballs; check the bundle's external imports in `report.json` |
| `server/discover` returns `protocolVersion undefined` | the MCP bin was packaged outside the package root, so `../package.json` (server metadata) was missing |
| `ReferenceError: __require is not defined` | a bin bundle kept `import.meta.main`; the gate defines it to `true` for bins |
| CLI/MCP exit code 1 with `bun:sqlite` / `node:sqlite` message | runtime is older than Node 22 or not Bun |
| declaration emit fails with `TS6059` | a bundled workspace package was type-resolved from `src/`; resolve it from emitted `.d.ts` instead |
