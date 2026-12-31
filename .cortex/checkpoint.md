# Run checkpoint — Release v2.3.7 (2026-12-31)

- **Status:** VERIFIED (release commit on `main`; tag `v2.3.7` cut from this commit) — resolves the production Bun RSS OOM incident observed on `v2.3.6` (`0cfa9d09`) under concurrent 2048-d ingest/recall on 8 GiB hosts by shipping cgroup-aware default daemon memory bounds (`maxVectorSlabBytes`: 15% of Linux cgroup v2/v1 limit or host RAM, clamped 64–512 MiB, CLI `--max-vector-slab-bytes` and `CORTEX_MAX_VECTOR_SLAB_BYTES`), process-wide concurrency gates across all worker roles (`embed` engine proxy + daemon-wide `ingest`/`enrich`/`vision`/`ocr` semaphores), OS-RSS-reclaiming soft cache shedding (`CortexEngine.shedMemoryCaches()` + `Bun.gc(true)` + `Bun.shrink()` on timer and cooperative request/ingest checkpoints with rate-limited `[cortex:memory]` logs), no-thrash slab refusal latching and exact-vector LRU eviction, FTS `pendingDeltas` cap (`4,096`) with automatic catch-up rebuild, O(N²) and unbounded-RAM fixes across living-page refresh (`explainBelief`), re-embedding (`1,024`-row keyset windows), enrichment (`512`-row vectorization, cleared `finish()` maps, numeric-only scheduler records, hub-capped `evidenceByEntity`, bounded `packBins`), ingest (`32 MiB` `pendingBytes` ceiling, immediate `spec.files[i]` release, capped lazy-enrich queue), connectors (in-place `itemSourceUris`, capped receipt history) and parsers (64 MiB Docling cap, cumulative PDF media cap, WeakMap `knownFiles`, clamped OCR batch size, bounded morphology caches), zero-SQL `/health.memory` (`< 4 KiB`) + `GET /v1/memory` + `cortex doctor` advisories, `bun --smol` + auth-mode-safe `/health` probes, and aligned `3g`/`4g`/swappiness `10` Compose templates. Zero on-disk schema or data-format changes (safe rollback to `v2.3.6` with the same `/data` volume).
- **Release commit contents:** public `v2.3.7` entry in `apps/docs/pages/changelog.mdx` (naming `v2.3.6` / `0cfa9d09`, upgrade env changes, Coolify limits and rollback safety); tag release highlights in `.github/workflows/release-packages.yml`; version parity bumped to `2.3.7` across root/workspace manifests, runtime version constants, Python SDK, all five Hermes versioned files, Rust crate/lockfile, OpenAPI (`HealthMemory` + `GET /v1/memory`), SDK types, docs/skill templates, eval/test fixtures and runbooks; skills manifest regenerated and byte-for-byte synced; updated `P110_CORE_DECLARATION_DIGEST` in `evals/reproduce/src/p110-custody.ts`.
- **Verification gates (all PASS on the release working tree with pinned Bun 1.4.4, Node 22.22.3, Python 3.13.5):**
  - `bun install --frozen-lockfile --offline`: no changes · `bun.lock` unchanged · `NODE_OPTIONS=--max-old-space-size=4096 bun run typecheck`: `0` errors
  - `bun run test:ts`: **`11,332` pass / `17` skip / `0` fail** (`1,160` files, `290,247` expect calls)
  - `bun run test:py`: **`991` tests, `0` fail / `6` skipped** (`83` evals, `94` ops/execution, `407` Hermes with `6` skipped, `407` sdk-python)
  - `bun run test:conformance`: **`56/56`** · `bun run test:e2e`: **`179/179`** · `bun run test:agent-self-setup`: **`45/45`** · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,090/1,090`** (`36` pages) · `validate-docs.test.mjs`: **`37/37`** · `check-receipt-parity --strict`: **`395/395`** (`0` errors, `0` warnings) · `build-manifest.mjs --check`: synced (`16` active, `0` archived, `17` files hashed)
  - `apps/docs` Zudoku build: **PASS** (`71` routes prerendered, pagefind, sitemap, `llms.txt`/`llms-full.txt`) · `apps/skills-portal` Next.js build: **PASS**
  - `bun test scripts/release/test`: **`46/46` pass** (incl. 5-tarball pack-and-smoke) · `quickstart-smoke.ts --require`: **PASS** (`5` `2.3.7` tarballs verified on Node `v22.22.3` + Bun `1.4.4`) · `p71-license-audit.ts`: **`0` errors / `0` warnings**
  - Compose & healthcheck checks: `docker compose config -q` valid on `docker-compose.coolify.yml`, `deploy/coolify/docker-compose.yml` and `deploy/coolify/docker-compose.tailscale.yml`; live 4-mode `curl` healthcheck verification (open `0`, valid key `0`, invalid key `1`, unset key + `CORTEX_REQUIRE_API_KEY=on` fallback to `GET /` `0`)
  - Production-scale 39k evidence / 26k beliefs (`65,000` × `2048`-d vectors = `508 MiB` raw Float32) reproduction under 3 GiB container default budget (`461 MiB` slab cap): cold recall `1,148.7 ms` (needle found), warm `p50=127.7 ms` / `p95=379.3 ms`, `0` refusals across 20 recalls, `slabPeak=24 MiB`, steady OS RSS `357.1 MiB`, soft shed dropped OS RSS `357.3 MiB → 282.5 MiB` (`-74.8 MiB`, `slabReserved=0 B`); 12×128 2048-d concurrent ingest capped at `peakInFlightEmbedBatches=8`
- **Unchanged caveats:** native Rust (`native/cortexd`) remains uncompiled and source-reviewed only; Compose validation uses `docker compose config -q` via the local Podman shim (no full Docker runtime or remote Coolify deployment claimed); external datasets, live LLM reader/judge, third-party host utility benchmarks and dedicated 30-minute / 60k / 352k stress hardware remain unmeasured/unclaimed.

---

# Run checkpoint — Release v2.3.6 (2026-12-30)

- **Status:** VERIFIED (release commit on `main`; tag `v2.3.6` cut from this commit) — ships the cumulative local delta since `v2.3.5`: live correctness and evidence recovery (UTF-8 byte spans, media descriptor erasure, calendar-aware clocks, durable sync/restore barriers), unified recall finalizer budget with exact-rational TypeScript/Python quantity and tokenizer parity, grounded answer sessions, scale honesty with strict ratio and honest `fitClaim`/`fastPreviewOk` separation, accurate vector replay telemetry and slab peak reservations, encrypted-sync tombstone cursor convergence, multi-tenant hub `scope_forbidden` isolation and per-scope audit attribution, surgical multi-host installers and legacy cleanup, opt-in Pi/Hermes `requireGrant`, headless Chromium CDP `/ui` coverage, CLI+MCP+Python shared-daemon interop, live stop/reopen verified-quote packaging smoke, internal engine seam modularization with byte-identical public declarations, and fail-closed deterministic qualification.
- **Release commit contents:** public `v2.3.6` entry in `apps/docs/pages/changelog.mdx`; tag release highlights in `.github/workflows/release-packages.yml`; version parity bumped to `2.3.6` across root/workspace manifests, runtime version constants, Python SDK, all five Hermes versioned files, Rust crate/lockfile, OpenAPI, docs/skill templates, eval/test fixtures and runbooks; skills manifest regenerated and byte-for-byte synced; source delta includes the previously verified cumulative local work on top of `v2.3.5` (`8f62c6fb`) plus version bump.
- **Verification gates (all PASS on the release working tree with pinned Bun 1.4.4, Node 22.22.3, Python 3.13.5):**
  - `bun install --frozen-lockfile --offline`: no changes · `bun.lock` unchanged · `NODE_OPTIONS=--max-old-space-size=4096 bun run typecheck`: `0` errors
  - `bun run test:ts`: **`11,315` pass / `17` skip / `0` fail** (`1,158` files, `290,116` expect calls)
  - `bun run test:py`: **`991` tests, `0` fail / `6` skipped** (`83` evals, `94` ops/execution, `407` Hermes with `6` skipped, `407` sdk-python)
  - `bun run test:conformance`: **`56/56`** · `bun run test:e2e`: **`179/179`** · `bun run test:agent-self-setup`: **`45/45`** · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,087/1,087`** (`36` pages) · `validate-docs.test.mjs`: **`37/37`** · `check-receipt-parity --strict`: **`395/395`** (`0` errors, `0` warnings) · `build-manifest.mjs --check`: synced (`16` active, `0` archived, `17` files hashed)
  - `apps/docs` Zudoku build: **PASS** · `apps/skills-portal` build: **PASS**
  - `bun test scripts/release/test`: **`46/46` pass** (incl. 5-tarball pack-and-smoke) · standalone `pack-and-smoke.ts`: **PASS** (`5` `2.3.6` tarballs, incl. live stop/reopen verified-quote lifecycle) · `quickstart-smoke.ts --require`: **PASS** · `p71-license-audit.ts`: **`0` errors / `0` warnings**
  - Python wheel gate: `mocaos_cortex-2.3.6-py3-none-any.whl` built in clean build venv, installed `--no-deps` into clean verify venv, six integration imports OK, `407` SDK tests OK
  - Docs image: `docker build --format docker -f deploy/coolify/Dockerfile.docs -t cortex-docs:release-check .` **PASS**; container smoke `/healthz` `200 text/plain`, `/llms.txt` `200 text/plain`, `/sitemap.xml` `200 text/xml`
- **Unchanged caveats:** native Rust (`native/cortexd`) remains uncompiled and source-reviewed only; container runtime evidence is Podman CLI Docker shim only (no Docker daemon or Coolify deployment claimed beyond the local image build/smoke); external datasets, live LLM reader/judge, third-party host utility benchmarks and dedicated 30-minute / 60k / 352k stress hardware remain unmeasured/unclaimed; `fastPreviewOk` remains distinct from contract `fitClaim`.

---

# Run checkpoint — Release v2.3.5 (2026-12-28)

- **Status:** VERIFIED (release commit on `main`; tag `v2.3.5` cut from this commit) — merges `feat/continuous-learning-2.3.5` (`6bde852d`, plus `6121ffd7` checkpoint) onto `main` at `838be724` and additively ships consent-gated continuous learning, recoverable work orders, maintained questions/living pages, the opt-in live learning worker, uniform recall read restrictions across REST/CLI/MCP/TypeScript/Python, app-only Coolify Compose, and the post-seal compact-MCP/SDK page-error gate fixes.
- **Release commit contents:** public `v2.3.5` entry in `apps/docs/pages/changelog.mdx`; version parity bumped to `2.3.5` across root/workspace manifests, runtime version constants, Python SDK, all five Hermes versioned files, Rust crate/lockfile, OpenAPI, docs/skill templates, eval/test fixtures, and runbooks; skills manifest regenerated and byte-for-byte synced; no source changes beyond the merged branch.
- **Verification gates (all PASS on the release commit with pinned Bun 1.4.4, Node 22.22.3, Python 3.13.5):**
  - `bun install --frozen-lockfile`: no changes · `NODE_OPTIONS=--max-old-space-size=4096 bun run typecheck`: `0` errors
  - `bun run test:ts`: **`10,501` pass / `17` skip / `0` fail** (`964` files, `240,029` assertions)
  - `bun run test:py`: **`949` OK / `6` skipped** (`77` evals, `94` ops/execution, `404` Hermes, `374` sdk-python)
  - `bun run test:conformance`: **`37/37`** · `bun run test:e2e`: **`172/172`** · `bun run test:agent-self-setup`: **`42/42`** · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,086/1,086`** (`validate-docs.test.mjs`: **`37/37`**) · `check-receipt-parity --strict`: **`395/395`** · `build-manifest.mjs --check`: synced · `p71-license-audit.ts`: **`0` errors / `0` warnings**
  - `apps/docs` Zudoku build: **PASS** (`71` routes prerendered, `llms.txt`/`llms-full.txt`/sitemap) · `apps/skills-portal` build: **PASS**
  - `bun test scripts/release/test`: **`46/46` pass** (incl. `2.3.5` 5-tarball pack-and-smoke on Bun 1.4.4 + Node 22.22.3) · standalone `pack-and-smoke.ts`: **PASS** (`5` `2.3.5` tarballs) · `quickstart-smoke.ts --require`: **PASS**
- **Toolchain note:** host default Bun is `1.2.22`, which has a `bun -e` `require(...)` exception-swallowing bug that failed one pre-existing action-world hidden-check test; re-ran all Bun gates under the repository/CI-pinned Bun `1.4.4` (`0` failures, matching the branch verification total `10,518` checks with `6` previously skipped checks now passing).
- **Not run locally:** PyPI clean-venv wheel gate (`python3` lacks `ensurepip` on this host; covered by `.github/workflows/release-packages.yml`); Docker daemon is reachable again but the deploy/Coolify runtime matrix was not re-exercised on the release commit (branch evidence remains config parity + disposable local HTTPS proxy).
- **Unchanged caveats:** Spec 28 Waves 103–110 remain deferred; native Rust changes remain source-reviewed only (no `cargo`/`rustc` on host); external dataset, pinned-judge, third-party host and stress-hardware tracks remain unmeasured/unclaimed.

---

# Release branch handoff checkpoint — v2.3.5 workload (2026-12-28 — VERIFIED & PUSHED)

- **Branch:** `feat/continuous-learning-2.3.5` pushed to `origin` from `main` base `838be72490911a134c9020a334320db5ee42e0c5` (`main` untouched; first source commit `6bde852da71be155265f2a3cee7080f11d790841`; this checkpoint is a `.cortex/`-only successor commit).
- **Scope delivered:** prior uncommitted S2 baseline (Spec 27, Waves 89–98) + Spec 28 Waves 99–102 + app-only Coolify Compose variant (`deploy/coolify/docker-compose.yml` and updated `deploy/coolify/README.md`, keeping `docker-compose.tailscale.yml`) + Spec 28 design packet/index link. **Waves 103–110 are deferred** to the next campaign.
- **Frozen candidate:** `80f2d0ce8f185d96133c7446675585d74c46641ffe316fe9d6c2daa21bfe3687` (dual independent final reviews `m1-methods` PASS and `m1-integrity` PASS on this digest; 150 changed paths above S2). Post-seal gate fixes: concise daemon compact MCP tool descriptions keep compact `/mcp` under 60 KB; SDK page error codes preserve generic `http_error` for ordinary page errors while keeping `question.*`/`scope.revision_conflict` mapping; gate harness allows test-regenerated demo/live-benchmark report files without accepting source drift.
- **Verification:** isolated full gates and post-integration clean-clone verify gates both pass `26/26` with zero source-input drift. `typecheck` 0; `test:ts` 10,495 pass / 23 skip / 0 fail (964 files, 237,990 assertions); `test:py` 949 OK / 6 skipped (77 evals, 94 ops/execution, 404 Hermes, 374 sdk-python); conformance 37/37; e2e 172/172; onboarding 71 OK; validate-docs 1,085/1,085; docs tests 58/58; receipt-parity 395; manifest in sync; zudoku + skills-portal builds; license audit 0/0; release 46/46 incl. 5-tarball pack-and-smoke PASS; quickstart pass; replay pass; rebuild 25,100/25,100; qualification instrument `integrityPassed: true`, `canonicalPromotionEligible: false`; 1,000 schedules + crash cuts; live daemon/maintained-question/transports; cross-wire fence 15/15, resolution 19/19, restrictions 24/24 (answer 3 mismatches open for Wave 104: `answer-float-one`, `answer-float-composition-zero`, `answer-empty-support`); Compose config/3 env variants/9 negative controls + authenticated loopback HTTPS proxy pass.
- **Unmeasured/deferred:** Waves 103–110 not in this branch; native Rust uncompiled (no `rustc`/`cargo` on host); Docker daemon unavailable (Compose config + disposable local TLS proxy only, no container/deployment evidence); external datasets/host/stress tracks unmeasured; no changelog edit, version bump, tag, release, deployment or `main` change.
- **Run records:** `/home/ubuntu/.local/state/cortex-live-2812/.cortex/runs/w99-110-2812/` (symlink `/tmp/opencode/l28`), manifest `m1-manifest.json`, handoff `handoff.json`, checks under `checks/m1-isolated` and `checks/m1-verify`.
- **Next steps for release colleague:** merge `feat/continuous-learning-2.3.5` into `main`, add public `v2.3.5` entry to `apps/docs/pages/changelog.mdx`, bump version parity to `2.3.5` per `scripts/release/README.md` + `docs/engineering/RELEASE-RUNBOOK.md` (validated by `scripts/release/test`), run release gates, tag and push `v2.3.5`.
- **Next campaign:** resume Spec 28 Waves 103–110 after the release baseline; scratch run ledger and checkpoint remain under `/tmp/opencode/l28`.

---

# Execution checkpoint — Continuous learning (2026-12-28 — COMPLETED, LOCAL UNCOMMITTED)

- **Authorized:** “lets go” for [Spec 27](../docs/v2/27-CONTINUOUS-LEARNING.md) and [execution plan](../plans/2026-12-28-continuous-learning.md). Local execution only; `HEAD` unchanged at `838be72490911a134c9020a334320db5ee42e0c5` (no commit, push, tag, publication, release, or changelog edit).
- **Completion State:** **10/10 waves sealed (`seal89`..`seal98`, `400/400` graph nodes succeeded, `320/320` worker receipts verified, `0` outstanding leases)**, dual final reviews **`methods98` PASS + `integrity98` PASS** on frozen `24778bec…`, single-writer integration onto the live working tree, 5-file cross-wave integration fix (`post-fix-review` PASS), final live digest **`885e9ebbd5af27efcc230aed23257b77b080df3458bdac8127b1d5f4fce08946`**, zero added Hindsight mentions across the entire cumulative delta (`seals/98-final.patch`). Run record: `.cortex/runs/w89-98-2812/handoff.json`.
- **Full Workspace Gates (all PASS on isolated clone matching final live digest `885e9ebb…`):**
  - `bun run typecheck`: `0` errors
  - `bun run test:ts`: **`10,300` pass / `23` skip / `0` fail** (`905` files, `233,320` assertions)
  - `bun run test:py`: **`910` pass / `0` fail** (`evals: 61`, `ops/execution: 83`, `hermes: 404`, `sdk-python: 362`)
  - `scripts/release/p71-license-audit.ts`: **`0` errors, `0` warnings**
  - `evals/reproduce/src/p89-replay.ts`: **`12/12` `productFindings` true** (`expiredLeaseRecovered: true`, `projectionSafe: true`)
  - `evals/reproduce/src/p92-rebuild.ts`: **`25,100/25,100` checks, `0` errors**
  - `evals/reproduce/src/p98-qualify.ts`: **`integrityPassed: true`**, **`localEngineeringHandoffReady: true`**, **`canonicalPromotionEligible: false`** (honest unmeasured tracks: `longmemeval_s_external_dataset`, `pinned_reader_and_human_judge_calibration`, `real_installed_third_party_host_subprocesses`, `dedicated_352k_6gib_stress_hardware`)
  - `scripts/release/test`: **`46/46` pass** (5-tarball `pack-and-smoke` on Bun + Node 22)

## Next action

Awaiting explicit user review and instruction on local uncommitted changes (optional external dataset/host/stress tracks, or commit/changelog/release steps). Do not commit, push, tag, release, or edit changelogs without explicit user instruction.

---

# Design checkpoint — Continuous learning (2026-12-28)

- **Status:** analysis and design complete on the 2.3.4 baseline `838be724`; implementation proposed. [Spec 27](../docs/v2/27-CONTINUOUS-LEARNING.md) · [execution plan and replay](../plans/2026-12-28-continuous-learning.md) · [assignments](../plans/2026-12-28-continuous-learning.slots.md) · [graph](../plans/2026-12-28-continuous-learning.graph.json). Local design receipt: `.cortex/runs/continuous-learning-design-2812/run.json`.
- **Slice · planning / rung 1:** 32 read-only analysis assignments; coordinator verified disposable-store observations for expired work, capture replay and unrelated page context on empty recall. Preserve OB-01–17; proposed OB-18–21 cover consent, durable effects, answer freshness and reversible guidance. Terminology and documentation-only matrix selection reconciled; retained live rows and probe definitions verified identical. Core changes are comments only.
- **Checks:** `bun --no-env-file run typecheck` passed; `test:ts` 9,775 passed / 17 skipped / 0 failed; `test:py` 901 ran / 6 skipped / 0 failed. Public docs 1,041 checks passed; strict receipt parity 395 passed. Graph schema, runner validation and planning passed (400 nodes, 710 edges, 10 × 32 primary assignments); all 11 joins exercised with success, missing result, timeout and disagreement. Static checks establish plan consistency, not implementation or new benchmark scores.
- **Next:** the first implementation step on authorization is to freeze the installed baseline and independent controls in Wave 89. No implementation run or release started.

---

# Run checkpoint — Release v2.3.4 (2026-12-27)

- **Status:** VERIFIED & RELEASED (`v2.3.4` on `main`) — fixes multi-GB dense-recall heap spikes / OOMs and cold `/health` stalls on large high-dimensional scopes (`352k × 2048`), keeps warm binary indexes incremental across governed writes, bounds empty-text scope sampling, and includes the post-`v2.3.3` SQLite open-contention, WAL-close and version-parity hardening.
- **Changes:**
  - **Core (`packages/core/src/{engine.ts,gateway.ts,p61-shortlist-batch.ts,vector-index.ts}` + `packages/core/test/{p86-vector-snapshot-cost-gate.test.ts,p86-vector-index-parity.test.ts,recall-perf-and-phases.test.ts}`):**
    - Cost-gated `scopedVectorSnapshotFor()` at `4,096` rows and `64 MiB` (`scopedVectorSlabBytes` including minimum slab capacity and auxiliary typed arrays) via a bounded covering-index probe (`LIMIT 4097`, fail-closed on SQL error, overflow-checked during raw-blob streaming), replaced `.slice()` tail trimming with zero-copy `.subarray()` while compacting large sparse backing slabs (`> 4 MiB` and `≤ 25%` filled).
    - Unified all 9 `ensureVectorIndexScopeHydrated()` call sites (dense recall, multi-scope prescreen, sub-query/multihop/residual/alias legs, implicit conflict detection) onto one cooperative keyset-paged loader (`~8 ms` event-loop yields, globally serialized to at most 1 staged `InMemoryVectorIndex` at a time, single-flight per scope, atomic publication via `InMemoryVectorIndex.replaceScope()`, bounded 8-scope eviction).
    - Added atomic `VectorMutationListener` on `WriteGateway` (supporting nested savepoint and `transactionAsync` rollback truncation) so governed writes update warm binary indexes and replay onto in-flight builds without triggering full-scope reloads, while raw/external SQLite mutations remain caught via per-scope `vectors`/`evidence`/`beliefs` epochs.
    - Removed the unbounded full-table Float32 SQL fallback in `collectDensePool()`, added pre-shortlist `isEligible` filtering, deterministic `(distance ASC, itemId ASC)` Hamming tie-breaking and `exactThreshold` parity (`≤ 256`) in `ScopePartition.search()`, and capped scope text-sampling read attempts at `2,000` (`MAX_EVIDENCE_TEXT_SAMPLE_ATTEMPTS`).
  - **Synthetic 6 GiB cgroup verification (`352,342 × 2,048` vectors, `MemoryMax=6G`, `MemorySwapMax=2G`):**
    - Calibrated cold HTTP probe (dropped OS page cache): `1,005 MiB` peak RSS (`2,732 MiB` cgroup peak, `0` swap, `0` OOM, `0` snapshots, `128` exact-cache rows), cold recall `25.0 s` (`degraded: false`), warm recalls `353–366 ms`, `/health` `85/85` responses with `0` timeouts `≥ 5 s` (max `4,415 ms`).
    - Uncalibrated HTTP probe: `1,051 MiB` peak RSS (`955 MiB` cgroup peak, `0` swap, `0` OOM), cold recall `6.6 s`, warm recalls `240–263 ms`, `/health` `22/22` responses (max `1,640 ms`, `0` timeouts `≥ 5 s`).
    - Differential parity: `175/175` paired comparisons vs unmodified `9a16531f` snapshot (exact candidate counts, identical hit order, score delta `< 1e-6`); red-proof `0/10` pass on unmodified `9a16531f`, `10/10` pass on candidate.
- **Verification gates (all PASS on v2.3.4):**
  - `NODE_OPTIONS=--max-old-space-size=4096 bun run typecheck`: `0` errors
  - `packages/{core,mcp,sdk,cli}/test` + `scripts/release/test` (`428` files): **`5,874` pass / `1` skip / `0` fail**
  - `bun run test:conformance`: **`37/37`** · `bun run test:e2e`: **`172/172`** · `bun run test:agent-self-setup`: **`38/38`**
  - `bun run test:py`: **`901` tests OK** (`6` skipped) · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,039/1,039`** (`validate-docs.test.mjs`: **`37/37`**) · `build-manifest.mjs --check`: synced · `p71-license-audit`: `ok: true` · `bun install --frozen-lockfile`: OK
  - `scripts/release/pack-and-smoke.ts` (poisoned `CORTEX_URL=http://127.0.0.1:1`): **PASS** (5 `2.3.4` tarballs, Node v22.22.3 + Bun 1.2.22)

---

# Run checkpoint — Release v2.3.3 (2026-12-27)

- **Status:** VERIFIED & PR OPEN (`release/v2.3.3` -> `main`) — fixes the post-`v2.3.2` self-host observations on the 60.3k-evidence / 160.8k-belief Tier D store (60–73 s post-write `lexicalCorpus` rebuilds + `ftsIndexState: "building"` stuck behind O(N²) FTS5 virtual-table keyset scans + unbudgeted deadline `nothing_known` discard).
- **Changes:**
  - **Core (`packages/core/src/{p70-memory-fts.ts,gateway.ts,engine.ts,types.ts,multi-scope.ts}`):**
    - Switched `buildScopedMemoryFtsIndexChunked()` from SQLite FTS5 virtual-table `WHERE rowid > ?` (O(N²) linear scan from rowid 1 on every chunk) to O(log N) `INTEGER PRIMARY KEY` seeks on `${table}_content` (`WHERE id > ? ORDER BY id ASC LIMIT 500`, with automatic virtual-table fallback). Measured on Node v22.22.3: 60,000 rows in `882.7 ms` (139 yields, max slice `23.11 ms`) so `ftsIndexState` reaches `"warm"` in seconds instead of stalling indefinitely.
    - Updated `WriteGateway.transaction()` to invoke `ftsListener.onCommit(events)` on every committed transaction (including 0-event non-FTS column updates like belief standing/metadata or evidence archive status) so warm `MemoryFtsIndex` and lexical caches advance their epochs instead of rebuilding.
    - Keyed `lexicalCorpusCache`, `lexicalAvgLengthCache`, and `lexicalDocumentCache` strictly on `scopedMemoryFtsEpoch(scopeId, "evidence_fts")` (belief assertions never invalidate them), added O(doc) incremental updates (`applyIncrementalLexicalCorpusUpsert` + `charOverlayDocs` for `lexicalCharLeg`) on committed `evidence_fts` writes, cost-gated `lexicalCorpus` above `15,000` docs (`64 MiB` raw text cap) with O(1) `memoryTokenDocFreqs` fallback, bounded cold `lexicalAverageWeightedLength` sampling to `512` rows (`< 2 ms`) above `15,000` docs, and warmed `lexicalAverageWeightedLength` in `prewarmScope()`.
    - Added additive `lexicalCorpusBuildMs` and `lexicalCorpusState` (`"warm" | "built" | "skipped_large_scope" | "ineligible"`) to `RecallPhaseStats` (`types.ts`, `multi-scope.ts`, `openapi.yaml`, `benchmarks/operations.mdx`).
    - Added unbudgeted recall deadline safety net: default recalls (no explicit `deadlineMs`/`budget`/`signal`) crossing 60 s preserve already-completed verified responses or FTS5 fallback candidates with `status: "ok"`, `degraded: true`, `incompleteReason: "deadline_exceeded"`, and honest `stats.elapsedMs`, while explicit `deadlineMs`/`budget`/`signal` callers retain strict Wave 61 degraded abstention.
- **Verification gates (all PASS on v2.3.3):**
  - `bun run typecheck`: `0` errors
  - `packages/{core,mcp,sdk,cli}/test` + `scripts/release/test` (`426` files): **`5,863+` pass / `1` skip / `0` fail** (`scripts/release/test`: `45/45`)
  - `bun run test:conformance`: **`37/37`** · `bun run test:e2e`: **`172/172`**
  - `bun run test:py`: **`900/900` OK** · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,038/1,038`** (`validate-docs.test.mjs`: **`37/37`**) · `build-manifest.mjs --check`: synced · `p71-license-audit`: `ok: true` · `bun install --frozen-lockfile`: OK
  - `scripts/release/pack-and-smoke.ts` (poisoned `CORTEX_URL=http://127.0.0.1:1`): **PASS** (5 `2.3.3` tarballs, Node v22.22.3 + Bun 1.2.22)

---

# Run checkpoint — Release v2.3.2 (2026-12-26)

- **Status:** VERIFIED & PR OPEN (`release/v2.3.2` -> `main`) — fixes post-write 68–76 s blocking `MemoryFtsIndex` rebuilds reported after `v2.3.1` deployment on a 60k-evidence / 160k-belief Tier D store.
- **Changes:**
  - **Core (`packages/core/src/{p70-memory-fts.ts,p80-scope-epoch-lru.ts,gateway.ts,engine.ts,types.ts,multi-scope.ts}`):**
    - Added incremental overlay (`upsertDocument`, `removeDocument`, `hasDocument`, `deltaCount`, `shouldCompact`) to `MemoryFtsIndex` + atomic commit/rollback `FtsMutationListener` on `WriteGateway` (`insertEvidenceFts`, `insertBeliefFts`, `deleteEvidenceFts`, `deleteBeliefFts`, `clearIndexes`). Governed writes update warm `MemoryFtsIndex` in < 1 ms; rolled-back transactions never mutate memory; external/raw-SQL writes remain caught by `scope_change_epochs` + `PRAGMA data_version`.
    - Keyed `scopedMemoryFtsEpoch(scopeId, table)` strictly on each table's own `scope_change_epochs` (`evidence` vs `beliefs`) so evidence writes never invalidate 160k-row `belief_fts`, and fixed unscoped `noteScopeWrite()` wipes in `forget({ evidenceId })`, `recordEvidenceBatch()`, and `assertBeliefBatch()`.
    - Added cooperative `buildScopedMemoryFtsIndexChunked()` (keyset chunks, 8 ms event-loop slices, `AbortSignal`, zero SQLite writes); large scopes (`> 4,000` rows) serve cold recalls immediately via SQLite FTS5 (no `/health` freeze, no 60 s `deadline_exceeded` `nothing_known`) while building `MemoryFtsIndex` off-loop and replaying concurrent writes.
    - Extended `prewarmScope()` (`--warmup`) to also warm `loadScopeEntityDictionary()` (write path) and cooperatively warm large-scope `evidence_fts` / `belief_fts`.
    - Added additive `ftsIndexBuildMs` and `ftsIndexState` (`"warm" | "building" | "sqlite_fallback"`) to `RecallPhaseStats` (`types.ts`, `multi-scope.ts`, `openapi.yaml`).
  - **CLI & Hermes (`packages/cli/src/daemon-client.ts`, `packages/adapters/hermes/cli.py`):**
    - Relaxed `DEFAULT_HEALTH_TIMEOUT_MS` `500 -> 2,000 ms` (`DEFAULT_LOCK_HEALTH_TIMEOUT_MS` `1,500 -> 3,000 ms`) with one short-backoff retry on timeout (ECONNREFUSED still fails fast), distinguishing `daemon busy / timed out` (`busy: true`) from stopped daemon.
  - **Release smoke (`scripts/release/lib.ts`):**
    - Added `isolatedSmokeEnv()` stripping all ambient `CORTEX_*` vars + pinning `HOME` to the disposable consumer dir + `--local` on CLI smoke steps + explicit isolated-target reporting so `pack-and-smoke.ts` never touches a live self-hosted daemon.
  - **Docs:** Consolidated `v2.3.1` + `v2.3.2` into one clean `## December 26, 2026 (v2.3.2)` entry in `apps/docs/pages/changelog.mdx` and documented `ftsIndexBuildMs` / `ftsIndexState` in `benchmarks/operations.mdx` + `openapi.yaml`.
- **Verification gates (all PASS on v2.3.2):**
  - `bun run typecheck`: `0` errors
  - `packages/{core,mcp,sdk,cli}/test` + `scripts/release/test` (`426` files): **`5,860` pass / `1` skip / `0` fail** (`92,987` assertions)
  - `bun run test:conformance`: **`37/37`** · `bun run test:e2e`: **`172/172`**
  - `bun run test:py`: **`900/900` OK** · `bun run test:hermes-onboarding`: **`71/71` OK**
  - `validate-docs`: **`1,037/1,037`** (`validate-docs.test.mjs`: **`37/37`**) · `build-manifest.mjs --check`: synced · `p71-license-audit`: `ok: true`
  - `scripts/release/pack-and-smoke.ts` (tested with poisoned `CORTEX_URL=http://127.0.0.1:1 CORTEX_SCOPE=scope:poisoned CORTEX_API_KEY=bad_key`): **PASS** (5 tarballs, Node v22.22.3 + Bun 1.2.22)

---

# Run checkpoint — Release v2.3.1 (2026-12-26)

- **Status:** VERIFIED & RELEASED (`v2.3.1`) — addresses Hermes self-host production feedback on upgraded 60k-evidence / 1M-relation Tier D stores.
- **Changes:**
  - **Core (`packages/core/src/p60-edge-projection.ts`, `packages/core/src/engine.ts`, `packages/core/src/version.ts`):**
    - Made `reconcileWeakProjectionForScope()` strictly O(write) via incremental `affectedEvidenceIds` / `affectedPairKeys` / `affectedMentionNames` across all governed paths (`recordEvidence`, `recordEvidenceBatch`, `forget`, `forgetEvidenceBatch`, `supersedeEvidence`, `upsertProjectedEdgesForEvidence`, `promoteIncrementalMentions`, `deleteProjectedEdgesForEvidence`), with O(1) empty-scope early return and covering index `idx_sentence_stats_scope_kind_count`.
    - Strictly isolated `syncVisible: false` (all governed engine writes never read/mutate `relations`, `entities`, or `entity_degrees`, preserving legacy Auto-KG `rel_auto_%` graphs immediately with no migration).
    - Replaced per-row `COUNT(*)` `syncEntityDegree` with batched `syncEntityDegreesBatch` (`UNION ALL` + `GROUP BY` once per sweep), protected legacy `auto_entity_links`-backed `rel_auto_%` relations from orphan sweeps, made `syncQualifiedWeakPair` incremental in-place for already-qualified pairs, and fixed SQLite query-planner selection (`PRIMARY KEY (scope_id, evidence_id)` prefix / unary `+` guards) eliminating O(scope) index scans during bulk ingest (`ingest-100mb-vision.test.ts`: `>325 s` timeout -> `117 s` PASS).
    - Exported `CORTEX_CORE_VERSION` (`2.3.1`) from `@mocaos/cortex-core`.
  - **Hermes provider (`packages/adapters/hermes/{client.py,__init__.py,config_schema.py,README.md}`):**
    - Added optional sidecar operator note seam (`prompt_note`, `recall_tool_note`, `tool_notes` in `$HERMES_HOME/cortex.json`, ≤ 600 chars, static/cache-stable, byte-identical defaults when absent, zero new `CORTEX_*` env vars, panel-supported in `config_schema.py`).
    - Documented the seam and `hermes memory status` misreported `NOT installed` troubleshooting (`python3 -m py_compile ~/.hermes/plugins/cortex/*.py`, `cortex doctor --harness hermes`).
  - **CLI & packaging (`packages/cli/src/{installer.ts,p64-doctor.ts,commands.ts}`, `scripts/release/lib.ts`):**
    - Upgraded `smokeCheckHermesPlugin` to run `py_compile` on every `.py` file (using a temp `.pyc` dir) + package/sibling import, exiting non-zero in `cortex install hermes` with exact `SyntaxError: <file>:<line>: <msg>` on failure.
    - Bundled Hermes provider files under `adapters/hermes/` inside the published `@mocaos/cortex` npm tarball.
    - Added `versions: { cli, core, corePath, prefixCoreVersion, versionDrift }` and `--harness hermes` / auto-detected `harnesses.hermes` preflight to `cortex doctor` (content-free).
  - **Docs & scale receipts (`apps/docs/pages/{changelog.mdx,benchmarks/operations.mdx,harness-wiring.mdx,guides/cli.mdx}`, `apps/skills-portal/public/hermes/SKILL.md`):**
    - Labeled 60k–250k scale receipts explicitly as **Tier A zero-model** with Tier C/D expectation notes.
- **Verification gates (all PASS on v2.3.1):**
  - `bun run typecheck` (`NODE_OPTIONS=--max-old-space-size=4096`): `0` errors
  - Package/app/ops/release TS suites (`550` files): **`7,880` pass / `15` skip / `0` fail** (`127,356` assertions, incl. `p60-index`, `installer`, `p64-doctor`, `ingest-100mb-vision`, `conflicts-and-graph-perf`, `scripts/release/test`)
  - `bun run test:conformance`: **`37` pass / `0` fail** (`1,382` assertions)
  - `bun run test:e2e`: **`172` pass / `0` fail** (`5,302` assertions)
  - `bun run test:py`: **`899` OK / `0` fail** (`61` evals + `83` ops/execution + `402` hermes + `353` sdk-python)
  - `bun run test:hermes-onboarding`: **`71/71` OK**
  - `apps/docs`: `validate-docs` **`1,037/1,037`** (`0` failures), `validate-docs.test.mjs` **`37/37`**, `build-manifest.mjs --check` **synced**
  - `scripts/release/p71-license-audit.ts --json`: `ok: true` (`0` errors, `0` warnings)
  - `scripts/release/pack-and-smoke.ts`: **PASS** (`5` tarballs on Node v22.22.3 + Bun 1.2.22, plus live Node 22 npm-consumer `cortex install hermes` + `cortex doctor --harness hermes --json` smoke)
  - PyPI local venv wheel gate: skipped locally (`python3.13-venv`/`ensurepip` absent on host); Python SDK version/zero-dep parity verified locally and wheel build/smoke gated by GitHub Actions `release-packages.yml` (`pypi-package` job).

---

# Run checkpoint — Waves 56–88 + Pre-Release Hardening SEALED (2026-12-26 — LOCAL COMMITS, NOT PUSHED)

- **Status:** COMPLETED & VERIFIED IN LIVE REPOSITORY (`16` clean thematic local commits on `main` above `a0f4b523`; zero pushes, tags, releases, or changelog edits pending user sign-off).
- **Qualification Bundle v3 (`.cortex/runs/w83-88/qualification-v3.json`):** `integrityPassed: true`, `canonicalPromotionEligible: true`, **`12` qualified tracks**, **`0` open tracks**, `3` honestly rejected tracks.
- **Full Workspace + Release Gates (all PASS on `c19b9b84`):**
  - `git diff --check`: `0` warnings (`CHANGELOG.md` & `apps/docs/pages/changelog.mdx` untouched)
  - `bun run typecheck`: `0` errors
  - `bun run test:ts`: **`9,753` pass / `17` skip / `0` fail** (`737` files, `227,403` assertions)
  - `bun run test:e2e`: **`172` pass / `0` fail** (`12` files, `5,286` assertions)
  - `bun run test:py`: **`897` OK / `0` fail**
  - `bun run test:hermes-onboarding`: **`71/71` OK**
  - `scripts/release/quickstart-smoke.ts --require`: **PASS** (Node v24.24.0 + Bun 1.4.4)
  - `scripts/release/pack-and-smoke.ts`: **PASS** (`5` tarballs, `--offline` consumer install, Node v24.24.0 + Bun 1.4.4)
  - `apps/docs`: `validate-docs` **`1,030/1,030`**, `validate-docs.test.mjs` **`37/37`**, `check-receipt-parity --strict` **`395/395`**, `zudoku build` **PASS** (`70` routes prerendered, OpenAPI YAML fixed)
  - `apps/skills-portal`: `check:manifest` synced + `next build` **PASS**; `apps/inspector`: `typecheck` 0 + **`330/330`** tests
  - `scripts/release/p71-license-audit.ts --json`: `ok: true`; MCP contract: **`8` canonical tools**, zero `packages/cli` imports in `packages/mcp/src/`
- **Pre-Release Polish & Full-Corpus Upgrades (`2e8cd7bc..c19b9b84`):**
  - **`2e8cd7bc` (release & docs):** Fixed unquoted YAML colons in `apps/docs/apis/openapi.yaml` that broke `zudoku build`; replaced hardcoded `"/tmp/opencode"` defaults in `scripts/release/` & `p71-license-audit.test.ts` with portable `TMPDIR` / `os.tmpdir()` fallback.
  - **`9bee1b1f` (coding-agent recall fix):** Fixed asymmetric `_` boundary in `CODE_IDENTIFIER_PATTERN`/`CODE_SURFACE_PATTERN` (`abstention-gate.ts`) and excluded workspace filenames (`docs/HISTORY.md`, `handoff/TURN1_PLAN.md`, `docs/README_V2.md`, `src/AuthHandler.ts`) from proper-noun anchors while keeping `Node.js`/`Next.js`/`Vue.js` and all code/entity/API-version negative controls intact (`LongMemEval-ORACLE` unchanged at `SR@5 = 0.943972`, `_abs = 15/30`; `abstention-bench` `1.0 / 1.0 / 0.0`; `4/4` `ho-midtask` worlds now recall `status: ok` with revocation #1).
  - **`ccfc9ae1` (SDK & public docs):** Re-exported opt-in lossless sufficiency verifier & offline hybrid ONNX RRF helpers/types from `@mocaos/cortex-client` (`244/244` SDK tests); refreshed `concepts/retrieval.mdx`, `guides/sdk.mdx`, `benchmarks/operations.mdx`, and `benchmarks/known-limitations.mdx`.
  - **`c19b9b84` (streaming hydration, flat-slab vectors & bounded LRUs):** Wired native `Statement.iterate` in `sqlite.ts`, flat parallel-array `ScopedVectorIndex` + `buildScopedVectorIndexFromRawBlobs` in `p61-shortlist-batch.ts`, bounded `2,048`-row lazy visibility LRU and `16 MiB` `evidencePlaintextCache` in `engine.ts` -> **60k/160k (5 procs):** cold **`954.9 ms`**, warm `p50 = 38.3 ms` / **`p95 = 73.8 ms`**, `0` read writes; **100k/250k (3 procs):** cold **`916.3 ms`**, warm `p50 = 42.3 ms` / **`p95 = 83.5 ms`**, 8-hot-scope RSS **`1,206 MB`**.
  - **4th BEIR domain (`FiQA`, 57,638 financial docs, 648 test queries -> 2,677 total BEIR queries verified offline, `.cortex/runs/w83-88/wave86-beir-fiqa.json`):** Tier A BM25 `0.2360` -> Apache-2.0 `rrf50` **`0.2950`** (`+0.0591`, CI `[+0.0500, +0.0686]`, `W/L/T = 227/28/393`, `p = 6.69e-40`) & `tri_rrf` **`0.3091`** (`+0.0732`, CI `[+0.0599, +0.0855]`, `W/L/T = 229/41/378`, `p = 7.56e-33`), `100%` exact pool permutation & `Recall@100` (`0.5094`) preserved.
  - **Full 500/500 LongMemEval-S live receipt (`.cortex/runs/w83-88/wave84-longmemeval-s-500q.json`):** Zero-model baseline `SR@5 = 0.9737` (`n = 470`), `_abs = 14/30`; opt-in lossless sufficiency verifier (`conf >= 0.75`) reaches **`27/30 (90.0%)` `_abs`** (`28/30 = 93.3%` at `conf >= 0.70`) with `2.660 pp` full-population `SR@5` loss (`2.234 pp` at `conf >= 0.80`; **`0.000 pp` loss on `single-session-preference`** across all `30/30` items).
- **Waves 83–87 Measured Highlights (`.cortex/runs/w83-88/` & `.cortex/runs/w73-82-2612/track-b/`):**
  - **Wave 83 (`6d357714`):** Imperative work-order recall + sentence-initial near-homonym fix -> live 37-world action oracle jumped **`81.08% (30/37)` -> `97.30% (36/37)`** (`+81.08 pp` vs all 3 baselines, `Holm p < 1e-6`, `0` regressions on LongMemEval-ORACLE `0.943972`, LongMemEval-S `13/30`, `abstention-bench` `1.0 / 1.0 / 0.0`).
  - **Wave 84 (`8e0c989a`):** Opt-in lossless sufficiency verifier & preference router (`p84-sufficiency-verifier.ts`) -> blind 130q LongMemEval-S achieved **`27/30 (90.0%)` `_abs`** (`28/30` at `conf >= 0.70`) with **`0.333 pp` SR@5 loss** (`0/95` false abstains on full-support answerables) + **`102/102`** on `p76-sufficiency-eval` matched-negative controls.
  - **Wave 85 (`6860043e`):** Lazy startup, compact typed-array `MemoryFtsIndex`, slab vectors & zero-closure visibility prototypes -> **60k/160k (`8` scopes):** open `704 -> 6.3 ms`, cold `43,000 -> 1,121 ms` (`38×` faster), single-scope RSS `9,317 -> 389 MB` (`23×` lower), all-8-scope RSS `1,605–1,696 MB` (`heap 631 MB`), warm `p95 = 171–178 ms`, stability `1.04–1.06`, `0` read writes, `8/8` churn & restore parity, `p82-resilience-audit: valid`; **100k/250k (`16` scopes) stretch:** open `7.1 ms`, cold `1,131 ms`, warm `p95 = 259–262 ms`, stability `1.0127`, RSS `1,433–1,554 MB` (`heap 525 MB`), `p82-resilience-audit: valid`.
  - **Wave 86 (`968c6ad2`):** Opt-in offline hybrid ONNX RRF reranker (`p86-hybrid-rerank.ts`: `rrf50` Apache-2.0 & `tri_rrf`, `allowRemoteModels = false`, deadline fallback) backed by 2,029 BEIR queries (`SciFact 0.7439`, `NFCorpus 0.3661`, `ArguAna 0.3634`).
  - **Wave 87 (`ff328dd3`):** `SKILL.md` First-Tool Routing Table -> **150 blind live skill-discovery trials hit `100.00% (75/75)` strict exact-tool match**, `0%` false negatives, `100%` valid args, `0` unauthorized writes, `gatePassed: true`; **24 brand-new unseen holdout worlds × 3 trials (`144` episodes, zero holdout tuning):** `cortex_default` **`pass^3 = 83.33% (20/24)`** vs `native_markdown_memory` `16.67% (4/24)` full oracle (`+66.67 pp`, `Holm p = 0.000031`, `p82-agent-utility-audit: valid`).

---

# Run checkpoint — w63-72-2512 (COMPLETED — WAVES 63–72 — LOCAL ONLY)

- **Status:** COMPLETED & VERIFIED IN LIVE REPOSITORY (local uncommitted working tree; `HEAD` untouched at `a0f4b523ce91`; no commit, push, release, deployment, or changelog edit).
- **All 10 Wave Seals Verified:** `seal63` .. `seal72` (`methods72` PASS, `integrity72` PASS, `0` blocking findings, `0` repo hygiene hits).
- **All 9/9 Full Live Workspace Gates PASS:**
  - `git diff --check`: 0 warnings
  - `bun run typecheck`: 0 errors
  - `bun run test:ts`: **7,948 pass / 17 skip / 0 fail** (483 files, 198,872 assertions)
  - `bun run test:py`: **353 pass / 0 fail**
  - `bun run test:e2e`: **172 pass / 0 fail** (12 files, 5,286 assertions)
  - `scripts/release/quickstart-smoke.ts --require`: PASS
  - `scripts/release/pack-and-smoke.ts`: PASS (5 tarballs with `LICENSE` + third-party MIT notices)
  - `scripts/release/p71-license-audit.ts --json`: PASS (`0` findings)
  - `node apps/docs/scripts/validate-docs.mjs` (+ `validate-docs.test.mjs`): PASS (`1,028` checks, `36` pages, `0` failures)
- **Local results (`scorecard.json`):** 14/14 receipt integrity checks passed. Numeric qualification is **open**; see the verifier rerun below.
  - Live zero-key ONNX Standard Ladder (`280q`): **`A 86.04 < B 89.38 < C 93.57`** all-7 (**`83.26 < 88.05 < 93.98`** 5-core; `p50 61.1 / 65.0 / 106.1 ms`; `multihop_hidden_bridge 35/40`, 4-hop `13/16`, `musique_2wiki 0.966`)
  - Full BEIR SciFact (`300q` / `5,183` docs): **`0.7270`** vs BM25 `0.6617` vs B0 `0.5912` (`+13.58 pp`, below the `0.740` floor)
  - Full BEIR NFCorpus (`323q` / `3,633` docs): **`0.3550`** vs BM25 `0.3069` vs B0 `0.3028` (`+5.22 pp`)
  - Full BEIR ArguAna (`1,406q` / `8,674` docs, post-fix development result, not a blind holdout): **`0.4353`** vs stemmed BM25 `0.4114` (nominal CI95 `[+0.0085, +0.0387]`, `R@100 0.9630`)
  - Full LongMemEval-S (earlier tree `eb36809d`, 470 answerable + 30 abstention; no generative reader): **`SR@5 0.9786`, `ALL-gold@5 446/470 (0.9489)`, `ANY-gold@5 0.9957`, `nDCG@10 0.9450`, `_abs 13/30`**
  - 12-slice authored multilingual tokenizer diagnostic: **`1.0000`** (36 queries; not full engine recall)
  - Held-Out 96q Abstention (all 3 operating points): **`63/63` strict-empty, `0/13` false abstentions, `0/19` hard negatives, `0` leaks**, structured `clarificationNeeded`
  - Entity resolution: **`36/36`** true merges, `0` false merges. Separate 12-task graph simulation passed; production graph lift is unmeasured.
  - Decision-Cost: **`120/120` integrity pass**, separated warm-hit vs build-miss latencies, `usd: null / unmeasured`
  - 10k/25k `ops-scale-small` (one run, 24 warm queries): **`ok: true`, warm `p50 167.9 ms / p95 222.0 ms`, `concurrentWriters: true (0 lost)`, `backupRestore.recallParity: true`, `0` leaks**
  - MCP & Doctor: **`8` canonical tools (`55,088 B` standard / `29,789 B` compact)**, `cortex doctor --disposable --offline` PASS

## Qualification review (local, 2026-12-25)

`verify-qualification.ts <bundle> --json` exits 0 for both stored bundles,
with `qualified: false`. Adding `--thresholds` exits 1 on both when checked
with the current verifier. The later bundle has 22 missing-metric findings,
four invalid paired arrays and a shared split-hash finding; the eight metrics
it could check passed. No paired bounds were checked. Preserve the original
receipts; use per-query raw results, track-specific splits, matched B0/B1 and
candidate runs, and separately disclose missed targets on the next comparison.
See `.cortex/runs/skill-ux-2512/{integrity,thresholds}-{62,72}.json`.

## Follow-up — agent skill UX (local, 2026-12-25)

See `.cortex/runs/skill-ux-2512/slice.md` for the portal changes, smoke
rehearsals, gate results and Hermes mock repair. Root + daily skill payload
69,588 → 19,020 bytes. A verified belief quote can be absent on recall even
when its evidence ID and source text survive; the skill checks source text
before quoting. The original 9/10 and corrected 10/10 mock results are retained.

## Active run — w73-82-2612 (Waves 73–82 — LOCAL UNCOMMITTED)

- **Approved:** Explicit user start (`"lets go"`, 2026-12-26) + explicit continuous-execution mandate across compaction cycles (`"Mach so lange weiter, auch über Compaction-Zyklen herüber hinaus, bis alle Waves abgeschlossen sind."`) for local-only execution of [Spec 26](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md) and [Plan](../plans/2026-12-26-correction-aware-agents.md).
- **Run Ledger:** `.cortex/runs/w73-82-2612/checkpoint.md`, `run.json`, `events.jsonl`, `queue.json`, `briefs/`.
- **Stage:** **COMPLETED (LOCAL UNCOMMITTED)** — **10/10 waves sealed (`seal73`..`seal82`, `398/398` graph nodes `succeeded`, `peak = 32`, `active = 0`)**, dual final reviews **`methods82`#2 PASS + `integrity82`#2 PASS**, all 377 cumulative files integrated uncommitted into `/home/ubuntu/coding/cortex-app` (`HEAD` unchanged at `a0f4b523ce91`, `CHANGELOG.md` and `apps/docs/pages/changelog.mdx` untouched), all workspace gates green (`typecheck`, `test:ts` `9,728 pass / 17 skip / 0 fail` across 730 files, `test:py` OK, `test:hermes-onboarding` `71/71`, `validate-docs` `1,030/1,030`, `check-receipt-parity --strict` `395/395`, live MCP standalone+daemon `quotePreserved: true`).

## Historical handoff — Waves 73–82

Awaiting user review of the local uncommitted Waves 73–82 workspace and `.cortex/runs/w73-82-2612/handoff.json`. Do not commit, push, tag, release, or edit `CHANGELOG.md` / `apps/docs/pages/changelog.mdx` without explicit user instruction.
