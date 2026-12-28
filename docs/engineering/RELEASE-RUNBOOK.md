# Release runbook — Cortex v2

Operator checklist for the first public Cortex v2 release: freeze v1, promote `v2` to `main`, publish the
npm and PyPI packages, cut `docs.cortex.eco` over to the v2 site, and ship the skills portal at
`cortexskills.org`.

Everything here is gated by a command with an exit code. If a step is red, stop — a red gate never gets
argued with, and a release never gets "just pushed through".

**Non-negotiable invariants**

1. **Every tag is immutable.** No `git tag -f`, no tag deletion, no re-pointing `v1-frozen` or any earlier
   `v1.*` tag. A mistake is fixed by cutting the next version.
2. **`main` is never rewritten.** Fast-forward or a PR merge only. No `git push --force`,
   `--force-with-lease` or `--no-verify` on `main`. Branch protection stays on for the whole promotion.
3. **A publish is traceable to a tag.** npm and PyPI artefacts are produced by
   `.github/workflows/release-packages.yml`, which runs only on a `v*.*.*` tag (or a manual dry run).
   Nothing is published from a branch push.
4. **No long-lived secret is needed to publish.** npm uses `--provenance` over OIDC with an automation
   token; PyPI uses trusted publishing. No credential is ever committed or pasted into a workflow log.
5. **`dist-tags` are the contract.** A prerelease publishes under `alpha` and must never move `latest`.

Toolchain: bun ≥ 1.2, Node ≥ 22.22 (the docs workspace declares `engines.node >= 22.22.0`), Python ≥ 3.11,
npm ≥ 10, git, and Docker for the docs image check.

---

## 1. Pre-release gates

Run these on a clean checkout of the commit that will become `main`. One command per line; every one must
exit 0 before moving on. `bun install --frozen-lockfile` first, and `git status --porcelain` must stay empty
afterwards (a gate that writes into the tree is a bug, not a pass).

### 1.1 TypeScript

```bash
bun install --frozen-lockfile
bun run typecheck
bun run test:ts
```

`test:ts` covers the core, MCP, SDK, CLI, connectors, hub, every adapter (Pi, OpenClaw, OpenCode,
Claude Code), feeders, worker, Postgres storage, sync, parsers, the Inspector, all demos, the evaluation
suites and `scripts/release/test` — including the end-to-end tarball smoke.

### 1.2 Python (stdlib only, zero third-party imports)

```bash
bun run test:py
```

This expands to the evaluation statistics suite, the bounded execution graphs, the Hermes memory-provider
adapter and the Python SDK.

### 1.3 Conformance and live end-to-end

```bash
bun run test:conformance
bun run test:e2e
```

`test:e2e` boots a real daemon on loopback and exercises connectors, governance surfaces and `/mcp`. It must
report zero secret leaks; a single leaked token fails the gate regardless of everything else being green.

### 1.4 Agent self-setup and Hermes onboarding

```bash
bun run test:agent-self-setup
bun run test:hermes-onboarding
```

The self-setup eval is judge-free and mock-only: an agent that receives nothing but `SKILL.md` and the
`/mcp` endpoint has to discover the source catalogue, ask for exactly the right credential fields, connect,
sync and recall with a citation. It must be 12/12 with zero secret leaks, ≤ 90 s, no internet.

### 1.5 Docs and skills manifests

```bash
node --test apps/docs/scripts/validate-docs.test.mjs
node apps/docs/scripts/validate-docs.mjs --root .
node apps/skills-portal/scripts/build-manifest.mjs --check
```

`validate-docs` is source-derived: nav paths, internal links, endpoint tables against
`packages/cli/src/server.ts` + `apps/docs/apis/openapi.yaml`, MCP tool names, `CORTEX_*` env documentation,
frontmatter, and OpenAPI schema parity in both directions.

The manifest check must be byte-for-byte idempotent. Regenerate and prove it:

```bash
node apps/skills-portal/scripts/build-manifest.mjs
git diff --exit-code -- apps/skills-portal/public/index.json apps/skills-portal/src/data/skills.generated.ts
```

### 1.6 npm package gate (dry run — publishes nothing)

```bash
bun run scripts/release/pack-and-smoke.ts
```

Exit 0 means all five publishable tarballs exist under `/tmp/opencode/cortex-pack-<runId>/`, install from
scratch into an empty consumer directory outside the workspace with `npm install --offline`, and then work
on **both** Bun and Node 22: `cortex init/record/recall/verify`, `cortex-mcp` answering `server/discover`
(`protocolVersion: 2026-07-28`) and `tools/list` (8 tools), plus `@mocaos/cortex-client` and
`@mocaos/cortex-pi` consumer imports.

The packages, in publish order (`core` first: every other tarball depends on it):

| Order | Package | Notes |
|---|---|---|
| 1 | `@mocaos/cortex-core` | engine, storage, retrieval, Auto-KG |
| 2 | `@mocaos/cortex-mcp` | bin `cortex-mcp` |
| 3 | `@mocaos/cortex-client` | TypeScript client |
| 4 | `@mocaos/cortex` | bin `cortex`; bundles the still-unpublished feeder/parser/sync/worker/inspector packages |
| 5 | `@mocaos/cortex-pi` | Pi SDK extension (6 tools, `session_start`) |

Copy the tarball SHA-256 digests from `report/report.md` into the release note.

### 1.7 PyPI wheel gate (clean venv, no dependencies)

Two independent venvs: one builds, one installs. The second one is the proof — `--no-deps` means anything
missing from the wheel fails immediately instead of being pulled from the registry.

```bash
python3 -m venv /tmp/opencode/cortex-pypi-build
/tmp/opencode/cortex-pypi-build/bin/python -m pip install --upgrade pip build
/tmp/opencode/cortex-pypi-build/bin/python -m build --outdir /tmp/opencode/cortex-pypi-dist packages/sdk-python

python3 -m venv /tmp/opencode/cortex-pypi-verify
/tmp/opencode/cortex-pypi-verify/bin/python -m pip install --upgrade pip
/tmp/opencode/cortex-pypi-verify/bin/python -m pip install --no-deps /tmp/opencode/cortex-pypi-dist/*.whl

/tmp/opencode/cortex-pypi-verify/bin/python - <<'PY'
import importlib
for name in (
    "cortex_memory",
    "cortex_memory.integrations.openai_agents",
    "cortex_memory.integrations.langgraph",
    "cortex_memory.integrations.litellm",
    "cortex_memory.integrations.crewai",
    "cortex_memory.integrations.pydantic_ai",
):
    importlib.import_module(name)
    print("import ok:", name)
PY

/tmp/opencode/cortex-pypi-verify/bin/python -m unittest discover -s packages/sdk-python/tests -p 'test_*.py' -v
```

Expected: one `mocaos_cortex-<version>-py3-none-any.whl`, six successful imports, and the full SDK suite
green against the installed wheel. `pip list` in the verify venv must show `mocaos-cortex` and nothing else
but `pip` — the SDK declares `dependencies = []` and that has to stay true.

### 1.8 Docs image builds

```bash
docker build -f deploy/coolify/Dockerfile.docs -t cortex-docs:release-check .
docker run --rm -d --name cortex-docs-check -p 18080:80 cortex-docs:release-check
curl -fsS http://127.0.0.1:18080/healthz
curl -fsS -o /dev/null -w '%{content_type}\n' http://127.0.0.1:18080/llms.txt   # text/plain
curl -fsS -o /dev/null -w '%{content_type}\n' http://127.0.0.1:18080/sitemap.xml # text/xml
docker rm -f cortex-docs-check
```

The image refuses to build if `DOCS_URL` contains `localhost`/`127.0.0.1`, and asserts that
`dist/llms.txt`, `dist/llms-full.txt`, `dist/sitemap.xml` and `dist/assets/` exist. On podman, build with
`--format docker` (the default OCI format silently drops the `HEALTHCHECK`); Docker/Coolify keeps it.

Build context: the repository root, as for the other Coolify images. `.dockerignore` keeps
`apps/docs` sources in that context (only its `node_modules` and `dist` are excluded), which is what lets
the Dockerfile install and build the Zudoku workspace member without shipping host artefacts.

---

## 2. Promotion: `v2` → `main`

`main` is the v1 release branch. `v2` is the branch being promoted. The promotion is a fast-forward, so
every v1 tag keeps pointing at exactly the commit it always pointed at.

### 2.1 Freeze v1

```bash
git fetch --tags --prune origin
git switch main
git pull --ff-only origin main

git tag -a v1-frozen -m "Freeze Cortex v1 before v2 promotion"
git push origin v1-frozen
```

- Annotated, not lightweight: the message is the freeze record.
- Confirm it landed on the protected `main` tip: `git rev-list -n1 main` and `git rev-list -n1 v1-frozen`
  print the same commit.
- `v1-frozen` and every existing `v1.*` tag are now permanent. Do not move them. If v1 ever needs a
  security patch, cut `v1.0.1` (or similar) from `v1-frozen` — never re-point a tag.

### 2.2 Confirm branch protection is still on

```bash
gh api repos/mocaOS/cortex-app/branches/main/protection \
  --jq '{checks: .required_status_checks.contexts, force: .allow_force_pushes.enabled, delete: .allow_deletions.enabled}'
```

`force` and `delete` must both be `false`, and the required checks must include the CI workflow's jobs
(TypeScript, Python, docs, skills manifest). Protection is never disabled "just for the merge" — no admin
override, no temporary bypass.

### 2.3 Fast-forward `main`

Local, linear history (preferred when you have push rights on a linear branch):

```bash
git switch main
git merge --ff-only origin/v2
git log --oneline -1          # the promoted v2 commit
git push origin main
```

Or via PR (`v2 → main`, rebase-merge or "rebase and merge" so no merge commit and no rewrite). The PR path
is required if protection forbids direct pushes.

Rules that hold either way:

- `--ff-only` or a linear PR merge. **Never** `git merge --no-ff` (an unnecessary merge commit), never
  `git push --force`, never a rebase of `main`.
- If the fast-forward is rejected, `main` has moved ahead of `v2` (a v1 hotfix). Rebase `v2` onto `main`,
  push `v2`, re-run **all** of §1 on the rebased commit, then fast-forward again.

### 2.4 Re-run the full gate on `main`

```bash
git switch main && git pull --ff-only origin main
bun install --frozen-lockfile
bun run typecheck
bun run test:ts
bun run test:py
bun run test:conformance
bun run test:e2e
bun run test:agent-self-setup
bun run test:hermes-onboarding
node apps/docs/scripts/validate-docs.mjs --root .
node apps/skills-portal/scripts/build-manifest.mjs --check
bun run scripts/release/pack-and-smoke.ts
```

Also confirm `.github/workflows/ci.yml` is green on `main` itself (`gh run list --branch main --limit 5`).
A promotion whose CI is red is not a promotion.

---

## 3. Publishing: npm + PyPI from a tag

### 3.1 Bump the version once, in every manifest

The workflow asserts the tag equals `VERSION` in `scripts/release/lib.ts`, and the pack gate asserts every
workspace manifest matches it — so a mismatch fails before anything is published.

| File | Field |
|---|---|
| `scripts/release/lib.ts` | `VERSION` |
| `packages/core/package.json`, `packages/mcp/package.json`, `packages/sdk/package.json`, `packages/cli/package.json`, `packages/adapters/pi/package.json` | `version` |
| `package.json` (root, reference) | `version` |
| `apps/docs/package.json` | `version` |
| `packages/sdk-python/pyproject.toml` | `version` in PEP 440 form: npm `2.3.5` → `2.3.5` |
| `packages/sdk-python/cortex_memory/client.py` | `SDK_VERSION` — must equal the same PEP 440 version |

The workflow refuses to publish when the tag, `pyproject.toml`, `SDK_VERSION` and the built wheel disagree,
so a half-finished bump cannot reach immutable PyPI.

Commit (`chore(release): 2.3.5`), push, and let §1 run green on that commit **before** tagging.

### 3.2 Dry run the workflow

```bash
gh workflow run release-packages.yml -f dry_run=true
gh run watch
```

`dry_run` defaults to `true` and is informational: a `workflow_dispatch` run is **always** a dry run — it
executes `verify-gates`, packs and smoke-tests the five tarballs, builds the wheel in a clean venv and runs
the SDK suite against it, and publishes nothing. npm and PyPI publish only on a tag push.

### 3.3 Cut the tag

Before tagging, make sure the public release body carries this release's
highlights: `apps/docs/pages/changelog.mdx` is the source for the public entry,
and the `Publish the GitHub Release` step in `.github/workflows/release-packages.yml`
hardcodes the `## Highlights in \`vX.Y.Z\`` blocks (`generate_release_notes`
only appends the auto-generated "What's Changed" list). Add or condense the new
release block there so the tag-triggered release page does not fall back to an
older headline.

```bash
git switch main && git pull --ff-only origin main
git tag -a v2.3.5 -m "Cortex 2.3.5"
git push origin v2.3.5
```

The tag push starts `.github/workflows/release-packages.yml`:

1. `verify-gates` — tag/version parity, then typecheck, `test:ts`, `test:py`, conformance, E2E, docs
   validation, skills manifest check, the docs site build and the npm pack-and-smoke (Bun + Node 22
   consumers).
2. `npm-packages` — `bun run scripts/release/pack-and-smoke.ts` on Bun + Node 22, then publishes the
   **staged, smoke-tested** directories in dependency order (`core → mcp → client → cli → pi`) with
   `--access public --provenance` and `--tag latest` for a stable version / `--tag alpha` for a prerelease.
   The dist-tag is derived from the packed version, never from the branch, so an alpha cannot move `latest`.
   The job then re-reads the registry and asserts every package resolves to the published version.
3. `pypi-package` — builds the wheel in a clean venv, installs it into a second clean venv with
   `--no-deps`, import-checks all six modules, runs the SDK suite, asserts that `${GITHUB_REF_NAME#v}`
   (rendered in PEP 440) equals `pyproject.toml`, `SDK_VERSION` and the built wheel filename, and only then
   publishes with `pypa/gh-action-pypi-publish@release/v1`. The job itself is **not** `continue-on-error`:
   a broken wheel, a failed install, an import error, a failing SDK test or a tag/version mismatch turns the
   tag red. Only the publish step is conditional: a `Detect PyPI publishing config (optional, tag never
   blocks)` step resolves `mode=oidc` (`PYPI_TRUSTED_PUBLISHING=true`), `mode=token` (`secrets.PYPI_API_TOKEN`)
   or `mode=skip`, and the matching publish step runs — with `skip-existing: true`, so re-running the same
   tag uploads only the files still missing.

Repository configuration required once:

- `NPM_TOKEN` — a granular npm automation token with publish rights on the `@mocaos` scope. Optional on a
  tag: without it the job emits a warning and skips npm publish, while the pack-and-smoke still runs and
  fails hard. Re-running the tag later publishes only the packages still missing from the registry.
- PyPI — register the Trusted Publisher on pypi.org (owner `mocaOS`, repository `cortex-app`, workflow
  `release-packages.yml`, no environment) and set the repository variable
  `PYPI_TRUSTED_PUBLISHING=true`; alternatively configure `secrets.PYPI_API_TOKEN` as a fallback. When
  neither is set, the wheel is still built, `--no-deps` import-checked and unit-tested, and the publish step
  is skipped with a warning so the tag stays green.

A manual dispatch never publishes to npm or PyPI; only a tag push does.

### 3.4 Verify the registries actually serve the tarballs

```bash
npm view @mocaos/cortex dist-tags

mkdir -p /tmp/opencode/cortex-registry-check && cd /tmp/opencode/cortex-registry-check
npm init -y >/dev/null
npm install @mocaos/cortex-core @mocaos/cortex-client @mocaos/cortex-mcp @mocaos/cortex-pi @mocaos/cortex
node --no-warnings node_modules/@mocaos/cortex/dist/cortex.js init --json --dir ./data
node --no-warnings node_modules/@mocaos/cortex/dist/cortex.js verify --json --dir ./data
npx --yes cortex-mcp --help
```

```bash
python3 -m venv /tmp/opencode/cortex-py-check
/tmp/opencode/cortex-py-check/bin/python -m pip install mocaos-cortex==2.3.5
/tmp/opencode/cortex-py-check/bin/python -c "import cortex_memory; print(cortex_memory.__version__)"
```

`dist-tags` must read `latest=2.3.5` (or `alpha=2.3.5` with `latest` untouched). PyPI versions are
immutable: a bad wheel means a new version and a new tag, never `--force`/delete-and-reupload as a habit.

### 3.5 Partial publish (npm, and a re-run of PyPI)

If npm failed after `core` landed, publishing is genuinely resumable: the publish loop skips any package
whose exact version already resolves on the registry (`npm view "$name@$version" version`), so re-running the
same tag's `npm-packages` job from the Actions UI (or `gh run rerun <run-id> --failed`) publishes only what is
still missing instead of failing on `E409`. The `Verify the registry serves what was published` step then
proves every package resolves before the job is green.

PyPI is different in one respect: a version is immutable, so a bad wheel cannot be replaced — fix the wheel,
bump the version and cut the next tag. A transient failure mid-upload does not wedge the tag, though:
`skip-existing: true` makes a re-run of the same tag upload only the files still missing.

---

## 4. Cutover: `docs.cortex.eco` v1 → v2

The domain is one Coolify resource built from `main`. Before the promotion it served the v1 docs; after it
serves the v2 site built by `deploy/coolify/Dockerfile.docs`.

1. **Build an image from the promoted commit and smoke it locally** (§1.8). Do not deploy an unbuilt change.
2. **Point the Coolify resource at the Dockerfile.** Build pack: Dockerfile. Dockerfile location:
   `deploy/coolify/Dockerfile.docs`. Branch/commit: the promoted `main` commit (or the release tag).
   Build argument `DOCS_URL=https://docs.cortex.eco`. Port `80`. Healthcheck path `/healthz`.
   The `apps/docs/nixpacks.toml` path stays valid for nixpacks deploys, but the Dockerfile is the supported
   one: two stages, floating major/minor base images (`node:22-alpine`, `nginx:1.27-alpine`) and no
   build-time package fetching from an unpinned overlay.
3. **Deploy, then verify in this order:**

```bash
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' https://docs.cortex.eco/healthz   # 200 text/plain
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' https://docs.cortex.eco/llms.txt   # 200 text/plain
curl -fsS https://docs.cortex.eco/llms.txt | head -5
curl -fsS https://docs.cortex.eco/sitemap.xml | grep -o 'https://docs.cortex.eco/[^<]*' | head
```

No artefact may carry a `http://localhost:3000` / loopback **site** origin (`http://127.0.0.1:8787` daemon
calls inside quickstart examples are legitimate and expected). `DOCS_URL` is now only the deploy origin:
`apps/docs/zudoku.config.tsx` no longer reads it (the nav's `llms.txt` / `llms-full.txt` links left with the
removed Resources menu), so it is a build/deploy variable and the base URL that `validate-docs.mjs --live`
probes — unset there is itself a failed check. The sitemap host is the hardcoded `sitemap.siteUrl` in the
same config file. Check both: the delivered HTML/JS contains no loopback site origin, and every sitemap
`<loc>` uses the production host. `llms.txt` / `llms-full.txt` themselves are regenerated from the page
sources on every build.

4. **Run the live validator against the deployed site:**

```bash
DOCS_URL=https://docs.cortex.eco node apps/docs/scripts/validate-docs.mjs --live --root .
```

`--live` fails closed when `DOCS_URL` is unset (exit 1: the missing variable is itself a failed check) and
otherwise asserts that `/llms.txt` is reachable, at least 200 bytes and mentions every nav path, and that
`/llms-full.txt` is at least 50 KB. Run the offline checks in the same invocation so the deployed shape is
compared to the same source (`--root .`).

5. **Sample a handful of routes** for the real reader path — `/`, `/quickstart`, `/installation`,
   `/guides/mcp-server`, `/api` — and confirm the OpenAPI reference renders (the schema is inlined from
   `apps/docs/apis/openapi.yaml` at build time, so a broken reference means a broken build).
6. **Rollback** is one click: redeploy the previous Coolify deployment. `*` on `*.txt|md|xml|json` is cached
   for 300 s, so allow five minutes before judging a rollback (hashed assets are immutable and
   content-addressed, so they never need purging).

The v1 docs remain reproducible from the `v1-frozen` tag; if a v1 URL must stay reachable long-term, give it
its own subdomain and build the same Dockerfile from that tag (it builds `apps/docs` as it was at the freeze
commit).

---

## 5. Deploy the skills portal (`cortexskills.org`)

`apps/skills-portal` is a Next.js app with two generated artefacts committed to the tree:
`public/index.json` (the machine-readable manifest) and `src/data/skills.generated.ts` (the portal
catalogue). Both are produced by `node apps/skills-portal/scripts/build-manifest.mjs`, and CI fails if they
are stale.

1. **Regenerate and prove idempotency on the promoted commit:**

```bash
node apps/skills-portal/scripts/build-manifest.mjs
git status --porcelain -- apps/skills-portal/public/index.json apps/skills-portal/src/data/skills.generated.ts
node apps/skills-portal/scripts/build-manifest.mjs --check
```

`git status` prints nothing and `--check` exits 0.

2. **Deploy on Vercel** — project root `apps/skills-portal`, production branch `main`, domain
   `cortexskills.org`. `apps/skills-portal/vercel.json` supplies the CORS headers (`/index.json`:
   `Access-Control-Allow-Origin: *`, `max-age=300`), the `text/markdown; charset=utf-8` content type for
   every `.md` response, and the `/<skill>` → `/<skill>/SKILL.md` rewrite that installed agents rely on.
3. **Verify the deployed manifest matches the committed tree, hash for hash:**

```bash
node apps/skills-portal/scripts/build-manifest.mjs --check
sha256sum apps/skills-portal/public/index.json
curl -fsS https://cortexskills.org/index.json | sha256sum
```

Both digests must be identical. Then verify every file the manifest advertises is served byte-for-byte. The
v2 catalogue is active-only — the 16 shipped skills, `totals.archived: 0`, no `skills/archive/` tree — so the
check covers the root entry plus every active skill:

```bash
node --input-type=module - <<'JS'
const base = "https://cortexskills.org";
const index = await (await fetch(`${base}/index.json`)).json();
const digest = async (bytes) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
const entries = [
  index.root,
  ...index.skills.filter((skill) => skill.status === "active").flatMap((skill) => skill.files),
];
let bad = 0;
for (const entry of entries) {
  // Manifest paths are site-root relative for served files.
  const path = entry.path.startsWith("/") ? entry.path : `/${entry.path}`;
  const response = await fetch(`${base}${path}`);
  const body = new Uint8Array(await response.arrayBuffer());
  const ok = response.ok && body.byteLength === entry.bytes && (await digest(body)) === entry.sha256;
  console.log(`${ok ? "ok  " : "FAIL"} ${path} ${body.byteLength}/${entry.bytes} bytes`);
  if (!ok) bad += 1;
}
if (bad > 0) { console.error(`${bad} file(s) drifted from index.json`); process.exit(1); }
JS
```

4. **Verify the agent entry points**, because these are the URLs every installed harness fetches:

```bash
curl -fsS https://cortexskills.org/SKILL.md | head -5
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' https://cortexskills.org/cortex/SKILL.md
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' https://cortexskills.org/mcp        # text/markdown via rewrite
curl -fsS https://cortexskills.org/index.json | python3 -m json.tool > /dev/null
```

`Content-Type` must be `text/markdown; charset=utf-8` for `.md` responses and `application/json` for the
manifest. A `text/html` answer means a Vercel rewrite is being overridden.

5. The published `SKILL.md` set is exactly what the self-setup eval (§1.4) consumed — same skills, same
   entry points, same hashes. If a skill description changes, regenerate the manifest in the same commit,
   otherwise the portal and the eval disagree.

---

## 6. Definition of done

- [ ] §1 green on the promoted commit, including the npm pack-and-smoke gate and the clean-venv wheel smoke
- [ ] `v1-frozen` pushed, pointing at the old `main` tip; every v1 tag untouched
- [ ] `main` fast-forwarded to the promoted commit, branch protection verified on, full gate re-run green
- [ ] `dist-tags` shows the new version (`latest` for GA, `alpha` for a prerelease) on all five packages
- [ ] `mocaos-cortex` installs from PyPI into a clean venv and imports the six modules
- [ ] `docs.cortex.eco` serves the v2 site and `validate-docs --live` passes against it
- [ ] `cortexskills.org/index.json` hash equals the committed file and every advertised `SKILL.md` matches
- [ ] Release note carries the tarball SHA-256 digests and the wheel filename
