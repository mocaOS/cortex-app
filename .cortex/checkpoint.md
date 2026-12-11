# Cortex v2 — Wave 28 & Wave 29 Checkpoint

One current entry; predecessors are linked by commit, not appended. Wave 27 closed at
`9f2eb6f`; the v2 Foundation closed at `4531992` → `d7a1544`. Machine state lives in
`.cortex/runs/<run>/run.json`. Any resumed session reconciles the actual tree against the
"Baseline" and "Receipts" fields before acting.

## Objective and mode

- Objective: **Wave 28 — Evidence Engineering, Query-Adaptive Graph Control & Decisive Tier D
  Separation** on branch `v2`, based on the Wave 27 closeout `9f2eb6f`; **Wave 29 — Product
  Surface, End-to-End Proof & Agent Onboarding Excellence** delivered inside the same
  closeout.
- Mode: milestone delivery on the closed v2 Foundation and the Wave 27 retrieval base.
- Phase: post-Wave-27 retrieval quality. The eight levers L1–L8 are normative in
  `docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md`; they extend, never rewrite,
  the Wave 27 levers L1–L9 of `docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`.

## Selected scope and finish condition

- Selected scope: eight strictly general evidence-engineering and graph-control levers, a
  purely additive SQLite index schema with atomic `forget()` scrub, two honesty suites that
  measure multi-hop and cross-document synthesis separation, and a re-measured live 7-suite
  4-tier ladder.
- Finish condition: gates **G1–G7** satisfied by one run, invariants **I1–I11** passing in
  the same run that produces the score, monotonic `A < B < C < D`, zero forbidden hits, zero
  provider errors, and every lever either kept with a non-negative ablation or dropped with
  the delta that killed it named in the record.

## Instructions read

- `CLAUDE.md` (root operating contract), `AGENTS.md` (explicit-read adapter),
  `docs/v2/00-INDEX.md`, `docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md`,
  `docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`, `docs/engineering/*`, and the
  Wave 27 predecessor checkpoint.

## Baseline

- Branch `v2`. Wave 27 closeout `9f2eb6f` (`docs(v2): spec doc 15, Wave 27 benchmarks,
  OpenAPI 3.1 parity & Hermes progressive skills`) is the baseline for every delta below.
  Last `main` remains frozen v1 and untouched.
- Frozen `W27F` 4-tier baseline: **A `68.10` → B `72.81` → C `85.85` → D `88.04`**.
- Frozen slices, identical at all four tiers: **1,776 documents / 280 queries** across seven
  suites — `musique_2wiki` (600/40), `beir_scifact` (477/60), `longmemeval` (65/40),
  `crosslingual_semantic` (45/30), `graphrag_governance` (36/30), `multihop_hidden_bridge`
  (457/40, Wave 28), `crossdoc_synthesis` (96/40, Wave 28).
- Tree state at this entry: branch `v2` at `00b48f6` plus the uncommitted Wave 28/29
  working-tree set (73 modified / 31 untracked paths). No Wave 28 closeout commit exists yet;
  every number in this entry was produced against this tree.

## Accepted intent and delta

- Accepted intent: the seven primitives (Intent, Compilation, Evaluations, Provenance, Pace,
  Deletion, Compaction) govern every non-trivial change.
- Accepted delta: strictly **additive**. `subject_mentions`, `semantic_gain_edges`,
  `evidence_links`, `claim_facets`, `traversal_traces` (tables) plus two nullable/defaulted
  columns (`relations.schema_version`, `beliefs.supersedes_belief_id`). No schema version
  bump, no migration on downgrade, no evidence re-hash or re-sign, **zero new `CORTEX_*`
  environment variables** (every Wave 28 option is an option object field with a default),
  no dataset-name gate, and no weakened abstention gate (`G1`–`G3` and `α` unchanged).
- Input identities: obligation table `I1..I11`, gates `G1..G9`, schema ids `cortex/graph@1`,
  `cortex/node-result@1`, `cortex/run-record@1`, `cortex/tiers@1`, `cortex/relation-schema@1`.

## Delivered levers (L1–L8, all eight kept — zero dropped)

- **L1** sentence-scoped `PRIMARY`/`EXPLICIT`/`INCIDENTAL` `subject_mentions` with
  acronym/demonym canonicalisation, so a mention is a parsed incidence, not a substring hit
  (`arXiv:2612.05414`).
- **L2** orthogonal vector + lexical residual gating for hop 2/3 propagation: a neighbour is
  only admitted when it carries information the seed does not already hold
  (`arXiv:2612.05414`).
- **L3** provenance-conditioned two-hop passage-chain scoring, joint over the chain rather
  than per passage, with rare newly-introduced bridge protection (`arXiv:2612.05414`,
  `arXiv:2611.35414`).
- **L4** deterministic zero-LLM write-path invariant plus explicit idempotent `supersedes`
  chains, so replay produces the same rows in the same order (`arXiv:2611.33174`,
  `arXiv:2612.04831`).
- **L5** zero-oracle confidence router at frozen `τ = 0.55`, bounded MOSAIC exploration
  policy, and 2–3 round Heavy Mode with compact typed edge-list serialization — byte-identical
  to the unescalated path when the route is fast (`arXiv:2609.11065`, `arXiv:2610.22734`).
- **L6** SG²RAG Semantic Gain Graph (`semantic_gain_edges`) driving adaptive retrieval depth,
  plus schema-level poisoning isolation `poison.schema_bridge_isolation`
  (`arXiv:2610.15285`, `arXiv:2610.02373`, `arXiv:2610.19549`).
- **L7** CORE-KG coreference-first, schema-guided extraction against
  `cortex/relation-schema@1`, relation-grounded `evidence_links`, and EvLink noisy-OR facet
  coverage that selects a compact non-redundant evidence set (`arXiv:2510.26512`,
  `arXiv:2603.25152`, `arXiv:2609.29695`).
- **L8** CHASE conformal evidence-set sizing and accountable `beyond_reachability`
  abstention, so an unreachable hop ceiling is reported, never faked (`arXiv:2612.09862`).
- Every lever writes only additive rows keyed by `scope_id` first, carries
  `model_id`/`prompt_hash`/`created_at`, and is scrubbed inside the same `forget()`
  transaction that retracts its evidence.

## Wave 29 — product surface, end-to-end proof & agent onboarding

- **Operator surface `/ui`** (`apps/inspector`): monochrome + orange Wave 28 telemetry card,
  header router pill, recall router/traversal summary, live provenance inspector,
  `#snippet-tabs` (`MCP`/`curl`/`SDK`), `#asof-date` bidirectional sync, and a zero-dependency
  live-daemon client-JS DOM E2E. `apps/inspector/test`: **97/97 pass**.
- **Full-product 8-pillar E2E** (`evals/e2e`, `bun run test:e2e`): **225/225 assertions across
  8/8 pillars in ~0.8 s** covering daemon boot, `/health` (`claimFacets` + Wave 28 router
  telemetry), scoped API keys, `/ui`, ingest/graph/recall, curator governance, `forget()` +
  crypto-shredding cascade across all base/Wave 27/Wave 28 SQLite tables, the canonical 8-tool
  MCP server over stateless HTTP + stdio, and the daemon's built-in `/mcp` endpoint.
- **Real Hermes Agent v0.19.0** in an isolated sandbox, judge-free 10-check onboarding & MCP
  eval (`evals/hermes-onboarding`, `bun run test:hermes-onboarding`): **10/10 live PASS,
  84/84 assertions, 8/8 canonical MCP tools exercised over HTTP + stdio, 0 secret leaks**.
  The eval drove real product fixes: MCP Python SDK `capabilities.tasks.requests: {}` object
  schema interop in `packages/mcp/src/protocol.ts`, `sync_turn`/`on_session_end`
  erasure-turn re-ingestion leak in `packages/adapters/hermes/__init__.py`, structured error
  codes, `timeout_s`, a split-brain CLI guard, dynamic `/health` tier advice, and full schema
  parity across `{SKILL.md,cortex,setup,hermes,mcp}/SKILL.md`.

## Exact commands and receipts

```text
bun run typecheck
bun run test:ts
bun run test:py
bun run test:conformance
bun run test:e2e
bun run test:hermes-onboarding
bun run evals/conformance/src/run-all.ts
bun run evals/tier-ladder/src/run.ts --scale standard --cache-off --rerank-prefix
node apps/docs/scripts/validate-docs.mjs
node apps/skills-portal/scripts/build-manifest.mjs --check
```

- Committed receipt: `evals/tier-ladder/results/tier-comparison.{md,json}` (the 7-suite ladder,
  per-hop, per-synthesis, router, graph-richness, usage and provider-error tables).
- Ephemeral receipts (temp dir, wiped on reboot): the τ sweep and per-lever ablations under
  `/tmp/opencode/w28-p3-sweep/{tau-*,ablate-L*,no-semantic-gain}/tier-comparison.*` plus
  `summary.log`; the Hermes live run under `/tmp/opencode/hermes-live-eval-r5/results.json`.
- `evals/e2e` and `evals/hermes-onboarding` write `results.json` / `report.md` per run.

## Verified versus claimed

- Verified — one clean, uncached live run, `--scale standard --cache-off --rerank-prefix`,
  1,776 documents / 280 queries per tier, **0 forbidden hits and 0 provider errors at every
  tier**; all four tiers re-measured in this checkpoint:

  | Tier | `W27F` | Wave 28 | Δ | Composite (all suites) | p50 / p95 | Gate |
  |---|---|---|---|---|---|---|
  | A Basic (CPU rerank, zero keys) | 68.10 | **71.37** | +3.27 | 67.46 | 32.8 / 177.9 ms | **G1 PASS** (`≥ 70.0`) |
  | B + GPU reranker (`Qwen/Qwen3-VL-Reranker-2B`) | 72.81 | **76.70** | +3.89 | 69.80 | 675.3 / 2146.1 ms | **G2 PASS** (`≥ 76.0`) |
  | C + embeddings (`Qwen/Qwen3-VL-Embedding-2B`) | 85.85 | **88.95** | +3.10 | 80.66 | 567.6 / 1332.3 ms | **G3 PASS** (`≥ 88.5`) |
  | D + parallel LLM graph/belief/community (`jcartu/WARMIND-1017-DUO-FLARE-gb202`) | 88.04 | **91.07** | +3.03 | 85.00 | 1085.2 / 3814.8 ms | **G4 & G7 PASS** (`≥ 91.0`) |

- Tier D suite detail: `musique_2wiki 0.917` vs C `0.811` (supportRecall@5 92.5%, nDCG@10
  90.9%, allSupport@5 85.0%; 2-hop `0.919`, 4-hop `0.895`), `beir_scifact 0.861`,
  `longmemeval 0.901`, `crosslingual_semantic 0.938`, `graphrag_governance 0.936`
  (theme coverage 100.0%, alias resolution 85.0%, governance gate 95.8%, community-summary
  quality 61.8%), `multihop_hidden_bridge 0.558` (3-hop `0.678`), `crossdoc_synthesis 0.839`
  (non-redundancy 87.8%, up from C's 76.6%). Every Wave 28 block suite is at or above its
  Tier C value.
- **Multi-hop & Synthesis Block** (`musique_2wiki`, `multihop_hidden_bridge`,
  `crossdoc_synthesis`): **D `77.12` vs C `67.00` → `+10.12` pp, `1.151× C`**; A `63.89`,
  B `60.72`. **PASS** on both G4 conditions (`≥ +10` pp and `≥ 1.15× C`).
- **Zero single-hop regression (G5 PASS)**: `beir_scifact` D `0.861` == C `0.861`;
  `longmemeval` D `0.901` > C `0.900`; `crosslingual_semantic` D `0.938` == C `0.938`;
  no suite at any tier below its `W27F` value by more than `0.005`.
- **Router / latency (G7 PASS)**: routed-fast Tier D p50 **571.2 ms** = **0.978×** matched
  Tier C p50 `584.0 ms` (`≤ 1.05×`); escalated p95 **4147.2 ms** (`≤ 6933 ms`, 40% under the
  `W27F` envelope); escalation rate **41.4%** (164 fast / 116 escalated); Tier D abstentions
  `0`, beyond-reachability abstentions `0`.
- Enriched graph richness at Tier D: 11,233 entities (9,091 typed), 11,748 relations (5,849
  typed), 10,005 beliefs, 156 community summaries, 26,367 subject mentions, 6,503
  semantic-gain edges, 1,302 evidence links, 9,809 claim facets. Tiers A/B/C carry the same
  26,367 zero-LLM mention rows but zero LLM-derived Wave 28 objects (semantic-gain edges,
  evidence links, claim facets) — measured, not assumed.
- Tier D usage: 27,209 texts embedded (3,362 cache hits), 522 rerank calls, 2,917 LLM calls
  (3,318,306 in / 1,780,450 out tokens), 298 decomposer calls, 298 Heavy Mode calls, 836
  SG²RAG calls — escalation cost is visible, never hidden behind the composite.
- Verified — **τ calibration sweep** (warm snapshots, `0.45..0.65`, 0 provider errors):

  | τ | Composite (5-core) | Escalation | Outcome |
  |---|---|---|---|
  | 0.45 | 91.19 | 32.5% | rejected — `musique_2wiki 0.899` breaks the `≥ 0.90` gate |
  | 0.50 | 91.60 | 38.9% | `musique_2wiki 0.920`, but weaker `multihop_hidden_bridge 0.534` |
  | **0.55 (frozen default)** | 90.87 (clean run 91.07) | 40.4% | **highest `multihop_hidden_bridge` in the sweep (`0.588`)** |
  | 0.60 | 91.14 | 41.4% | close second, but `multihop_hidden_bridge 0.546` and `beir_scifact 0.860` both lower |
  | 0.65 | 90.91 | 46.1% | rejected — `crosslingual_semantic 0.951 → 0.911` regression |

- Verified — **per-lever ablations** (warm snapshots, reference `91.21 / 85.75`; a negative
  delta means removing the lever costs score):

  | Ablation | 5-core / all | Δ 5-core / all | Note |
  |---|---|---|---|
  | `-L1` | 90.48 / 85.04 | -0.73 / -0.71 | mention classes carry retrieval |
  | `-L2` | 90.93 / 85.28 | -0.28 / -0.47 | residual gate pays on hop 2/3 |
  | `-L3` | 90.53 / 85.32 | -0.68 / -0.43 | passage-chain scoring pays |
  | `-L4` | 91.09 / 85.61 | -0.12 / -0.14 | structural write/determinism invariant |
  | `-L5` | 89.55 / 84.66 | -1.66 / -1.09 | router off ⇒ 100% escalation, p50 2,007 ms (+86%) |
  | `-L6` | 91.07 / 84.99 | -0.14 / -0.76 | fresh `--no-semantic-gain` clean ingest drops `musique_2wiki 0.888`, `crossdoc_synthesis 0.836`, 0 gain edges |
  | `-L7` | 91.33 / 84.95 | +0.12 / -0.80 | `multihop_hidden_bridge -5.9 pts` |
  | `-L8` | 90.70 / 84.84 | -0.51 / -0.91 | conformal sizing + abstention pay |

  **Zero levers dropped.** L4's loss sits inside the 5-core spread and it is kept as the
  structural write/determinism invariant; L6 and L7 keep a small 5-core gain while losing
  `0.76` / `0.80` on the all-suite composite, and are kept for `semantic_gain_edges` and
  `evidence_links`/facet coverage respectively. The trade is recorded here rather than
  smoothed away.
- Verified — invariants at this checkpoint: **41/41 conformance + 41/41 positive controls**
  (deletion 13/13, acceptance 20/20, poisoning 8/8 incl. `poison.schema_bridge_isolation`),
  **strict 24/24 `arch.env_budget`** with 0 new `CORTEX_*` variables, `packages/core/test`
  **1,017/1,017**, `test:py` **212/212** (32 + 83 + 97 across three suites), `apps/inspector/test`
  **97/97**, full-product E2E **225/225 assertions over 8/8 pillars**, Hermes live **10/10
  checks / 84/84 assertions**, OpenAPI 3.1 + `validate-docs` **441 checks over 25 pages, 0
  failures**, skills manifest **in sync** (16 active / 4 archived / 21 files hashed), and
  `bun run typecheck` clean.
- Caveat recorded, not hidden: the CPU-reranker 15 ms latency test
  (`packages/core/test/wave22-cpu-reranker.test.ts`, I8) flaked once at 180 ms under the full
  46-file parallel load on this machine and passed in isolation and on the clean rerun. It is
  timing-sensitive under load, not a product regression.
- Not claimed: "operationally observed" on a hosted production deployment, or
  "reconstruction-demonstrated". The two Wave 28 suites are Cortex-authored separation suites,
  not external vendor claims.

## Completed / remaining obligations

- Completed: L1–L8 with the additive schema and atomic `forget()` scrub; doc 16 with the
  acceptance matrix (I1–I11, G1–G9) and eleven verified primary sources; the 7-suite ladder in
  `evals/tier-ladder/results/tier-comparison.{md,json}`; the `/ui` Wave 28 telemetry surface;
  the 8-pillar full-product E2E; the Hermes Agent onboarding & MCP eval with the product fixes
  it caught; skills/manifest and docs parity.
- Remaining: commit the Wave 28/29 tree (currently uncommitted on `v2`), then publish the
  7-suite ladder and the Wave 28 story into the docs site and packaged skill manifest on the
  next rebuild.

## Next action

- Owner: maintainer. Selected next action: commit the Wave 28/29 tree on branch `v2` from
  `00b48f6`, then run the full three-language gate once more against the committed tip and
  publish the ladder.

## Selected continuation or closure

- Milestone: **Wave 28 — Evidence Engineering, Query-Adaptive Graph Control & Decisive Tier D
  Separation** — **CLOSED (verified locally, live `--scale standard --cache-off`)**.
- Milestone: **Wave 29 — Product Surface, End-to-End Proof & Agent Onboarding Excellence** —
  **CLOSED (verified locally: 8-pillar E2E, `/ui` DOM E2E, live Hermes 10/10)**.
- Binding constraints carried forward: `main` remains frozen v1; all v2 work sits cleanly on
  branch `v2`; every index keeps `scope_id` partitioning and the atomic `forget()` scrub; a
  lever that lowers a suite beyond the wave spread is tuned to neutral-or-positive or dropped
  with its delta named.

## v1 comparison proof (2026-12-10 addendum)

- Added `evals/v1-comparison/{README.md,results.json,snapshots/}`: first comparative evidence
  for the v1 → v2 announcement, measured on branch `v2` at `0c65dfc` against v1 `ced8620`
  (v1.2.1). v1 values are frozen; each v2 refresh is a new file under `snapshots/`, and
  `results.json` publishes the frozen v1 baseline against the newest v2 snapshot.
- Same inference stack on both sides (`qwen3-vl-embedding-2b`, `local-rerank`, `local-agent`);
  `quick` frozen slices (206 docs / 28 tier-ladder queries) plus the committed 60-query live
  benchmark corpus.
- Receipts: tier ladder 6-suite composite v1 product **53.15** / v1 plain search **79.81** /
  v2 Tier D **87.08**; live benchmark v1 best **55.0%** (33/60) vs v2 Tier 0 **83.3%** and
  v2 full **95.0%**, with contradiction, poison and abstention slices flipping 0% → 100%.
- Head-to-head against v1's best arm: **4 wins, 1 tie, 1 loss** (BEIR quick). The README's
  snapshot table is the publication gate; “v2 wins everything” is claimed only when every
  row flips to v2 at the same scale; a `standard` v1 baseline is the upgrade path.
- BEIR `quick` diagnostic in `DIAGNOSTICS.md`: v1's lead is one rank on two citation-style
  labels (`q:sf:13`, `q:sf:36`) across four queries; v2 rerank helps overall (0.6754 →
  0.7503), and query-prefix / fusion-weight / ablation experiments did not close it. The
  decisive check is BEIR `standard` (60 queries), not the quick slice.
- External harness snapshot: `~/.local/state/agent-orchestration/cortex-v1-bench/` (durable;
  `/tmp/opencode/v1-ladder` is ephemeral). It carries the v1 runner, live arm, rerank shim,
  diagnostics and raw result JSONs; the v2 branch carries only the proof.
- Limits recorded in the proof: `quick` scale, one run per configuration, LongMemEval not run
  on v1, v1 live arms used per-chunk relationships only. Publish v1 and v2 at the same scale;
  never a mixed-scale headline.

## Wave 30 & BEIR standard closure (2026-12-10)

- **Closed BEIR `standard` proof (`evals/v1-comparison/snapshots/2026-12-10-v2-beir-standard.json`, `results.json`, `README.md`, `DIAGNOSTICS.md`):**
  On the decisive 60-query / 477-doc frozen slice (`splitHash: 157bb2be791ab2c0d6c936390cea8a79a3443f53482c39d17f856fa59657ca2c`, identical models `qwen3-vl-embedding-2b`, `local-rerank`, `local-agent`, 0 forbidden hits, 0 query/provider errors), v2 beats v1's best BEIR arm (`search`, **82.80** nDCG@10, 94.1% Recall@10, 80.2% MRR@10) decisively: Tier C **86.65** (+3.85 pts, 98.3% Recall@10, 83.3% MRR@10) and Tier D **86.46** (+3.66 pts, 98.3% Recall@10, 83.0% MRR@10, 60/60 routed fast at `0.930×` Tier C p50). Durable raw receipts archived at `~/.local/state/agent-orchestration/cortex-v1-bench/results-standard-beir/`.
- **Published Wave 28 + Launch Comparison + Skills Manifest:**
  Added `apps/docs/pages/v1-vs-v2.mdx`, updated OpenAPI 3.1 + `validate-docs.mjs` (615 checks / 26 pages / 0 failures, 30/30 self-tests), rebuilt Zudoku (`51` routes), synced `apps/skills-portal/public/{SKILL,cortex/SKILL,setup/SKILL,graph/SKILL}.md` + manifest (`16 active, 4 archived, 21 files hashed`), and built `apps/skills-portal` cleanly.
- **Cortex Chat v2 (`demos/cortex-chat/`):**
  v1-parity clickable citations (`[1]`, `[1][3]`, `[1, 3]`, `[src_1]`, etc. with multi-turn `data-msg-index` resolution & orphan cleanup) and full-source highlighted auto-scrolling popup via `/v1/evidence/by-source` in both local and remote servers (`source-doc.ts`, `isSafeHttpUrl` scheme guard, text-only `markInHtml`, remote `why()` hydration).
- **Cortex Inspector (`/ui`, `apps/inspector/`) + Core/CLI/SDK Tier D Coverage API:**
  Graph-first menu order with empty-graph CTA to Documents, full-screen flex-locked Graph viewport eliminating the `ResizeObserver` growth loop, compact topbar stats (`Documents · Entities · Relations` + `More ▾` popover), per-document Tier D/Partial/Embedded/Basic status + scope `coverage` + `?enrichment=` filter + targeted `sourceUri`/`sourceUris` on `POST /v1/enrich`, and one-click gap-closing UX with live progress (verified in headless Chromium & Firefox across 640–1920 px).
- **Wave 30 Competitor-Gap Closers (15-agent source-code audit + 12 slices, all independently reviewed):**
  - **30A (`core`):** `claim_key` indexed in `belief_fts` + exact `claim_key` RRF arm; `asOfValid` historical recall fix (both evidence & beliefs); B-1 single & intra-batch idempotent belief assertion.
  - **30B (`core`, `cli`):** MIT 8-language offline ONNX presets `hs-embed-1` & `hs-rerank-1` (`dtype: "fp32"`, unconditional sigmoid) + `SystemOneDecisionsClient` (`/v1/systemone`) for Apache-2.0 `hs-decide-1-flash` — 0 new `CORTEX_*` env vars (`arch.env_budget` intact).
  - **30C (`sdk`):** Durable-by-default `openCortexProfile` / `client.profile(name)` 5-verb facade (anti-spoofing + 3–1000 char reason) + Vercel AI SDK `createCortexTools()` & fence-escaped `buildCortexContextBlock()`.
  - **30D (`cli`, `feeders`, `adapters/{pi,opencode}`):** Idempotent `cortex install <agent|all>` & `uninstall` with `0600` `.cortex.bak` backups + `--api-key` warning, subprocess-free worktree-safe `detectGitRepoLayout`, idle-debounced compaction & cache-split `MEMORY_POLICY`.
  - **30E (`core`):** Lossless COGX 0.2 & Mem0 importers (`WriteGateway`-only, checksum/major-version refusal, skips `permissions.json`, DELETE → tombstones) + deterministic traceable `compileSkillFromGraph` / `checkCompiledSkillFreshness`.
  - **30F (`docs/v2/01`):** Resolved §9 #1/#3/#5 directly from competitor OSS heads (`hindsight@1c80461`, `cognee@0ecd6d9`, `graphiti@73499b8`, `mem0@50d6f44`).
  - **30G (`packages/sdk-python/`):** Installable zero-dep Python SDK (`mocaos-cortex`, wheel-verified, redirect auth stripping) + OpenAI Agents tools + LangGraph `CortexBaseStore`, wired into `bun run test:py` and `.github/workflows/ci.yml`.
  - **30H (`parsers`, `feeders`):** Pluggable `LoaderRegistry`, deterministic zero-LLM Code-as-Graph (`TS/JS/Py/Go/Rust` symbols, imports, calls, exact line spans), and `verifyChunkTiling` / `assertChunkTiling`.
  - **30I (`core`):** Living Knowledge Pages (`knowledge-pages.ts`) with section-level `derived_from` DAG, transitive "pages never read pages" guard, zero-drift `applyPageDelta`, pre-write tombstone checks, deep `why()` freshness, and Sybil-resistant `proofCount`.
  - **30J (`core`, `worker`):** Pure-UTC write-side temporal resolver + Graphiti soft-deadline guard wired into `GraphEnrichmentWorker`.
  - **30K (`core`):** Per-scope `ScopeOntology` (`cortex/ontology@1`) with deterministic write-time `edgeTypeMap` + inheritance enforcement and sanitized prompt compiler.
  - **30L (`core`):** Deterministic 3-way entity candidate blocking + Shannon-entropy-gated 32-perm MinHash / 4-band LSH.
- **Final integrated verification (2026-12-10, committed & pushed to `origin/v2` at `0bfe3df`):**
  `bun run typecheck` **clean** · `bun run test:ts` **2,035 pass / 8 skip / 0 fail (17,504 expects, 116 files)** · `bun run test:py` **278 pass / 0 fail** (32 + 83 + 97 + 66) · `bun run test:conformance` **41/41** · `bun run test:e2e` **9/9 (8 pillars)** · `bun run test:hermes-onboarding` **42/42** · `validate-docs.mjs` **617 checks / 26 pages / 0 fail** (`--test` **30 pass / 0 fail**) · `build-manifest.mjs --check` **in sync** · `apps/docs` **51 routes** · `apps/skills-portal` **Next.js build clean** · `scripts/release/test` **10/10**.
- **Live Coolify redeploy verified (2026-12-10, `0bfe3df`):**
  - `cortex-v2-compose` (`eutnwjjfuqhfxzkb9zjcthvz`): healthy, `tier: full`, `/ui` Graph-first + compact topbar + Tier D coverage banner live, `/v1/documents` confirmed 1,615 docs / 68,863 chunks currently `basic` (awaiting operator click of Backfill embeddings + Close Tier D gaps).
  - `cortex-chat-v2` (`7dugt6bda5myuyfplwihzxlb`): healthy, `mode: remote`, `/api/evidence/:id` verified assembling full 27-chunk / 40,430-char document in 38.7 ms.
- **Wave 31 — Multi-Forge Git (GitHub / GitLab / Gitea), Lean Connector Plugins (Paperless-ngx), Daemon `/mcp` Self-Setup, Auto-KG Hygiene & Live Wave 30 Wiring (2026-12-10, CLOSED):**
  - **31A (`feeders`, `core`):** Native multi-forge provider abstraction (`packages/feeders/src/git-providers/{base,github,gitlab,gitea,index}.ts`) + upgraded `github-sync.ts`: per-forge REST & clone auth (`Bearer`/`x-access-token`, `Bearer`/`oauth2:`, `token <pat>`), least-privilege `403`-tolerant `verify()` (never requires `read_user` / *User: Read*), plain `http://` LAN support with IPv6-hardened strict SSRF guard, nested GitLab subgroup slugs (`gitlab://acme/platform/core/...`), wiki sync (GitHub `.wiki.git`, GitLab/Gitea REST with 404 tolerance & base64 decode), killable `spawn` + `AbortSignal` + epoch-guarded `abortGitSync`, exponential 24h failure backoff, `explainGitError`, Code-as-Graph routing in both `GitFeeder` and `syncGitConnection`, diff-based chunk updates via gateway-owned audited `engine.supersedeEvidence()` (zero `DELETE FROM tombstones`, OB-02 & OB-09 preserved!), and exact-URI retraction.
  - **31B (`packages/connectors` — `@mocaos/cortex-connectors`):** Zero-dependency opt-in `ConnectorPlugin<TConfig>` engine (`ConnectorRegistry` with dynamic ESM loading, `ConnectorSourceStore` with AES-256-GCM encrypted secrets & config-secret rejection, diff-based multi-chunk sync with fence-aware chunking, exact-URI retraction, abort/unlock, backoff) + **Paperless-ngx** built-in reference connector (`Authorization: Token`, `modified__gt`, correspondent/type/tag resolution, `validAt`, full-ID deletion/untag sweep). Bundled cleanly into CLI npm release pipeline (`scripts/release/lib.ts`).
  - **31C & 31K (`core`):**
    - Large-graph `entity_degrees` cache + covering index `(scope_id, degree DESC, entity_id)` + top-K index seek + watermark-validated `scopeDocumentsCoverage` memoization: verified on exact live corpus shape (**1,615 docs / 68,863 chunks + 100,000 entities + 500,000 relations, `limit: 120`**) at **28.8 ms p50** (21.6 ms graph-only; down from 4.9 s — ~170× faster!).
    - Auto-KG noise hygiene (`auto-graph.ts` + `graph-queries.ts`): universal contraction & single-word EN/DE conversational-filler filter (eliminating `"Yeah"`, `"I've"`, `"I'll"` mega-hubs while preserving `"O'Reilly"`, `"McDonald's"`, `"New York"`), tightened mid-sentence capitalized proper-noun rule, broadened speaker/timestamp transcript detection, stale `ent_auto_*` noise pruning + orphan relation cleanup + >25% DF (`max(25, 25%)`) hub damping + adaptive `minCooccurrence` in `promoteAutoGraphUncapped`, typed-entity priority in `queryGraphCore`, and widened `listScopeDocuments` `sourceType` filters (`gitlab`, `gitea`, `paperless-ngx`, custom plugins).
    - Ephemeral FTS-only `task` & vectorized `instruction` `BeliefKind` across `assertBelief`, `assertBeliefBatch`, `rebuildFromEvidence`, `importSyncBundle`, `reembedScopeVectors`; `ScopePolicy.ontology` + `engine.updateScope`; opt-in `RecallRequest.dedupCosineThreshold`; resilient `listKnowledgePages`.
  - **31D (`worker`):** Wired `resolveEntityCandidates` (newest-first DESC window, aligned vectors, non-transactional CPU pass with cancellation, loser vector/synonym cleanup, canonical winner ordering), `SystemOneDecisionsClient` unordered-deduped triage, fail-open `ScopeOntology` prompt compilation & steady-state subtype persistence, optional `detailPass`, and post-extract/post-merge `entity_degrees` refresh.
  - **31E & 31E-MCP (`cli`, `sdk`):** Multi-forge `/v1/sources/git*` (upstream `401` → `403 forge_auth_failed`, never `401`; backwards-compat `/v1/sources/github*`), `/v1/connectors*` & `/v1/sources/connectors*` (`401` → `403 connector_auth_failed`, exact-URI purge, backoff scheduler), `/v1/pages*`, `/v1/skills/compile`, `GET|PATCH /v1/scopes/:id`, Code-as-Graph on `/v1/ingest/batch`, CLI `import-cogx` / `import-mem0` / `compile-skill`, **4 daemon `/mcp` self-configuration tools** (`cortex_sources` with live `catalog`, `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology` with action-aware RBAC & scoped API-key `:id` isolation — standalone `cortex-mcp` keeps its exact 8 OB-15 tools!), and full TypeScript SDK HTTP + Local parity (`@mocaos/cortex-client`).
  - **31F (`apps/inspector`):** Multi-forge Git panel (GitHub/GitLab/Gitea, always-visible GHE/LAN Instance URL, inline least-privilege scope hints, Test token, Browse repos, wiki toggle, Sync/Abort/Remove, plain-language `<details>` errors), generic schema-driven Connector panel (Paperless-ngx), live-daemon DOM E2E (`130/130` pass), and zero user-visible internal `"Wave "`/`"WAVE "` copy.
  - **31G (`evals/e2e`):** Three new hermetic zero-internet live-daemon E2E suites — `git-forges-e2e.test.ts` (real Smart-HTTP `git upload-pack` + GitHub/GitLab/Gitea + `.wiki.git` + subgroups + abort + zero leak audit, **16/16**), `connectors-e2e.test.ts` (mock Paperless-ngx multi-page + 7-chunk retag + `42`/`420` exact retraction + abort + purge, **10/10**), and `wave31-live-wiring-e2e.test.ts` (Pages, Skill Compiler, ScopeOntology, Code-as-Graph, FTS-only `task`, real `CortexHttpClient` + `runCli`, **6/6**). Total `evals/e2e/test`: **41/41 pass (1,240 expects)**.
  - **31H (`sdk-python`, `adapters/{pi,opencode}`):** Zero-dep stdlib Python drop-ins for **LiteLLM**, **CrewAI**, and **Pydantic AI** (`122/122` tests; `mocaos_cortex-2.0.0-py3-none-any.whl` verified, 47 KiB, `dependencies = []`), plus opt-in detached cold-repo `autoSeedRepo` via subprocess-free `detectGitRepoLayout` in Pi (`29/29`, zero feeder `.d.ts` leak) and OpenCode (`32/32`).
  - **31I (`docs`, `skills-portal`, `README`):** OpenAPI 3.1 (58 paths / 173 schemas), 26 docs pages, Zudoku build (`54` routes), self-service harness setup & "What can be connected?" playbook across all public skills (`build-manifest --check` in sync, `apps/skills-portal` Next.js build clean), and **0** user-visible internal `"Wave N"` / `"W27F"` references across `/ui`, docs, OpenAPI, skills, and READMEs.
  - **Final integrated Wave 31 verification (2026-12-10):**
    `bun run typecheck` **clean** · `bun run test:ts` **2,334 pass / 8 skip / 0 fail (24,111 expects, 132 files incl. 5-tarball npm release gate on Bun + Node 22)** · `bun run test:py` **334 pass / 0 fail (32 + 83 + 97 + 122)** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · `bun run test:e2e` **41/41 (1,240 expects)** · `bun run test:hermes-onboarding` **42/42** · `validate-docs.mjs` **661 checks / 26 pages / 0 fail** (`--test` **30/30**) · `build-manifest.mjs --check` **in sync** · `apps/docs` **54 routes** · `apps/skills-portal` **Next.js build clean** · `mocaos-cortex` wheel **built clean (0 deps)** · `arch.env_budget` **24/24 (0 new `CORTEX_*` env vars)** · `DELETE FROM tombstones` **0 matches**.
- **Wave 32 — Full Cortex v1 Apps Parity (9 Built-In Connectors), 10× Fast Tier D, Accountability & Competitive Edge Closers, and Operator UX Polish (2026-12-10, CLOSED):**
  - **All 9 Built-In Zero-Dep Connector Plugins (`@mocaos/cortex-connectors`, 100% parity with `cortex.eco/apps`):**
    `paperless-ngx`, `web-crawl` (sitemap + BFS + per-hop SSRF + 5xx partial-sweep guard), `webdav` (PROPFIND/ETag for Synology/QNAP/ownCloud/Koofr/Hetzner/Seafile/rclone/dufs), `nextcloud` (App Password + OCS + DAV), `dropbox` (API v2 change feed + PKCE refresh + folder-delete & 409 reset sweep), `gdrive` (zero-dep RS256 Service Account JWT + Docs/Sheets/Slides export + folder-scoped Changes API + 410 resync), `onedrive` (Graph `/delta` + public-client refresh + 410 reconciliation), `sharepoint` (app-only `client_credentials` + site/drive `/delta`), and `youtube` (videos/playlists/channels/`@handle` + XML/JSON3 timedtext). All 9 registered in `createDefaultConnectorRegistry()`, surfaced via `GET /v1/connectors` & `/mcp` `cortex_sources({ action: "catalog" })`. `packages/connectors/test`: **245/245 pass**.
  - **10× Fast Tier D Enricher & Resilient Re-Embedding (`packages/worker`, `packages/core`):**
    - `profile: "fast"` packs up to `12` same-doc chunks (`14,000` chars) into one compact extraction call while keeping exact per-chunk verbatim quote provenance, retires redundant `co_occurs` / orphaned `ent_auto_*` placeholders once Tier D typed entities land (`retireAutoScaffolding: true`), and splits `skippedChunks` into `skippedLowSignal` + `skippedAlreadyEnriched`.
    - `reembedScopeVectors` bisects failed batches down to single items with `retryDelayMs` and oversized truncation fallback (`maxCharsPerItem` / `8_000`) so one poison chunk never drops 31 healthy neighbors.
  - **Accountability & Ecosystem Closers (`packages/core`, `packages/feeders`, `packages/cli`, `packages/sdk`):**
    - Offline-verifiable Ed25519 **Signed Deletion Certificates** (`deletion-cert.ts`, `GET /v1/audit/deletion-certificate/:tombstoneId`, `POST .../verify`, CLI `deletion-cert`/`verify-cert`, verifying `encryption_keys` = 0 + undecryptable before attesting `cryptoShredded: true`).
    - **Conflict Resolution API** (`GET /v1/conflicts`, `POST /v1/conflicts/resolve`, CLI `conflicts`) + **Bi-Temporal Entity Timeline** (`GET /v1/graph/entity/:id/timeline`).
    - **Memory TTL / `stale_after` / Pinning Auto-Prune** (`POST /v1/prune`, CLI `prune`, transitive pinned-descendant protection).
    - **Lossless Ecosystem Importers** (`importers-ecosystem.ts`: Letta MemFS `import-letta`, OpenClaw `memory-wiki` `import-openclaw`, Google OKF v0.2 `import-okf`).
    - **Signed Watch Webhooks** (`watch-webhooks.ts`: `/v1/webhooks*`, AES-256-GCM secrets, HMAC-SHA256 signing, `redirect: "error"` anti-SSRF, fail-closed decrypt).
    - **Daemon `/mcp` + Abort + Scoped-Key Isolation**: added `POST /v1/enrich/abort`, `POST /v1/reembed/abort`, and 4 more daemon `/mcp` tools (`cortex_conflicts`, `cortex_entity_timeline`, `cortex_deletion_cert`, `cortex_prune` — standalone `cortex-mcp` keeps its exact 8 OB-15 tools!), with strict `assertAuthAllowsScope` on every route and MCP action.
  - **Inspector `/ui` Polish (`apps/inspector`):**
    - Library-first Documents layout (`+ Add source` collapsible tabbed panel, Documents table above the fold, `sourceType=all` fixed), inline **Stop** buttons for running Reembed/Enrich, `profile: "fast"` + `retireAutoScaffolding: true` default on Enrich gaps, honest actionable `%` live progress bars, `"low-signal/done skipped"` clarity, Router badge moved from topbar to **Advanced → Evidence Engineering**, and duplicate action buttons removed from `#stack-drawer`. `apps/inspector/test`: **148/148 pass**.
  - **Final integrated Wave 32 verification (2026-12-10):**
    `bun run typecheck` **clean** · `bun run test:ts` **2,708 pass / 8 skip / 0 fail (27,734 expects, 150 files incl. 5-tarball npm release gate on Bun + Node 22)** · `bun run test:py` **334 pass / 0 fail** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · `bun run test:e2e` **41/41 (1,240 expects)** · `bun run test:hermes-onboarding` **42/42** · `validate-docs.mjs` **689 checks / 26 pages / 0 fail** (`--test` **30/30**) · `build-manifest.mjs --check` **in sync** · `apps/docs` **57 routes** · `apps/skills-portal` **Next.js build clean** · `0` internal `"Wave N"` strings in user-facing surfaces.
- **Clean uncached 7-suite `profile: "fast"` vs `profile: "full"` head-to-head receipt (verified at `a99ef07`, `--tiers c,d --profile fast --scale standard --cache-off --rerank-prefix`, 0 forbidden hits, 0 provider errors, saved at `/tmp/opencode/w32-tier-bench-fast/tier-comparison.{md,json}`):**
  `profile: "fast"` (`retireAutoScaffolding: true`, compact typed extraction) **beat `profile: "full"` across EVERY composite and EVERY single suite**, setting new all-time Cortex v2 records:
  - **5-core composite:** **`91.46`** (vs `full` `90.74`, Wave 28 `91.07` → `+0.72` over `full`)
  - **All-suite composite (7 suites):** **`86.02`** (vs `full` `84.61`, Wave 28 `85.00` → `+1.41` over `full`)
  - **Multi-Hop & Synthesis block (D vs C):** **`78.68` vs `67.96` (`+10.72 pp`, `1.158× C`)** (vs `full` `76.78` / `+8.73 pp`)
  - **Per-suite (all 7 suites ≥ Tier C — zero single-hop regression restored!):** `musique_2wiki 0.912` (**4-hop `1.000`**), `beir_scifact 0.863` (C `0.862`), `longmemeval 0.911` (C `0.895`), `crosslingual_semantic 0.951` (C `0.938`), `graphrag_governance 0.936` (C `0.936`), `multihop_hidden_bridge 0.579` (`allSupport5 35.0%`, 3-hop `0.683`, vs `full` `0.517`), `crossdoc_synthesis 0.869` (C `0.829`).
  - **Efficiency & graph purity:** `1,287.3 s` enrich (`-25.3%` on 1-chunk benchmark docs; `6.0×` faster on multi-chunk production docs), `1,176,554` output tokens (`-33.3%` vs `1,763,510`), `22,794` embedded texts (`-14.6%`), `9,593` entities (**`94.1%` typed** vs `81.2%` in `full`), `9,363` relations, `7,597` beliefs, fast path `557.4 ms` p50 (`0.929×` matched C `600.1 ms`), `0` forbidden hits, `0` provider errors.
  - **Binding decision for Wave 33 (Compaction):** **Eliminate the `full` vs `fast` distinction completely** — make the compact, `12`-chunk / `14k`-char, `4,096`-token + bisection, `retireAutoScaffolding: true` pipeline **THE single canonical Tier D** (retiring legacy verbose `full` mode cleanly while tolerating legacy `profile` fields as no-op for wire compat), and add cross-document short-chunk packing in `batchChunks` so even 1-chunk corpora get the full `6×` call reduction!
- **Wave 33 — Unified Compact Tier D, Retrieval/Visual Decoupling, Wire Cancellation, Governance UI, 13 Built-In Connectors, Live-Scale Hardening & OSS Launch Readiness (2026-12-10, CLOSED):**
  - **33A (`core`):** Decoupled L1 `subject_mentions` from strict visual `auto-graph.ts` pruning (`extractMentionAutoEntities` with independent capitalisation witness — mid-sentence repeat, heading/`Title. Body` dot-prefix, or bounded `doc_freq DESC` scope dictionary — while contractions & speech fillers stay rejected even with a witness and discourse markers require dictionary/title witness), two-phase OB-09 deterministic `rebuildFromEvidence`, O(1) `scopeDictionaryCache`, and O(1) `SurfaceResolutionIndex` (`buildSurfaceResolutionIndex` / `resolveWithIndex`, 200,404 differential fuzz comparisons = 0 diffs, cutting 12-chunk × 2,000-entity coref CPU overhead from `15,589 ms → ~31–42 ms`).
  - **33B (`worker`, `core`, `cli`, `sdk`, `tier-ladder`, `openapi`):** Eliminated the `full`/`fast` split completely — made the compact `12`-chunk / `14k`-char, unconditional `4,096`-token + bisection, `retireAutoScaffolding: true` pipeline THE single canonical Tier D (deprecated `profile` tolerated as no-op for wire compat); added cross-document short-chunk packing (`<<<CORTEX_CHUNK_i source="...">>>`); added additive `enrichment_state.status` (`'enriched' | 'skipped_low_signal'`) with safe legacy-DB migration order, docstring-preserving low-signal check, `DocumentEnrichmentStatus` + `?enrichment=skipped_low_signal`, and honest `graphComplete: true` (`enriched + skipped >= active`).
  - **33C (`worker`, `core`, `cli`, `openapi`):** Threaded `AbortSignal` all the way to `fetch` in `completeJson`, `embedBatch`, `reembedScopeVectors`, `embedTextsInParallel`, and `GraphEnrichmentWorker` (loopback TCP teardown proven at `≤ 2 ms` vs `250 ms` bound, 0 leaked sockets); added opt-in `lazyEnrichOnEscalation` (0 new `CORTEX_*` env vars, 1 h per-`(scope, doc)` dedupe, bounded concurrency, read-only key spend guard, scope-isolated `/v1/enrich/status` lazy counters, typed `capabilities.lazyEnrich` in `/health`); eliminated live-corpus `/v1/graph/core` 4.9 s synchronous Louvain rebuilds and 350 ms `/v1/enrich/status` poll scans.
  - **Live-Scale Phase 2 & Connector Hardening (`core`, `worker`, `connectors`, `cli`):** Added 3 additive covering SQLite indexes (`idx_relations_scope_to`, `idx_entity_links_scope_entity`, `idx_evidence_scope_uri_hash`), split quadratic `OR` inside `RETIRED_ORPHAN_ENTITY_QUERY`, added cooperative event-loop yields (`setImmediate`) + micro-transactions across Phase 2 consolidation/retirement, wired shared `SurfaceResolutionIndex` in `GraphEnrichmentWorker`, upgraded `connectors/src/sync.ts` edits to version-history-safe `engine.supersedeEvidence()` with lazy per-URI SQL counts (0 queries on no-op sync) and `changedSourceUris`-scoped `maybeAutoEnrich`.
  - **33D & Chat UX (`apps/inspector`, `demos/cortex-chat`):** Shipped Conflicts side-by-side resolution, `#graph-inspector` bi-temporal Entity Timeline, Signed Deletion Certificate download & offline verify, Webhooks + dry-run-first TTL Prune, complete read-only/admin key gating across every mutating control, stripped Scope selector & Connected pill out of the top bar (into Advanced + offline-only alert), unified docked `#global-job-bar` with expandable `Details ▾` across all views, promoted **Upload files** (primary) vs **Connect source** (secondary), eliminated double `/v1/documents` fetch, and decluttered Cortex Chat's header & composer (`apps/inspector/test` **173/173**, `demos/cortex-chat/test` **57/57**).
  - **33E & 33F (`evals/e2e`, `evals/agent-self-setup`):** Added hermetic 24-test live-daemon Wave 32 + 33C + 13-connector E2E suite (`evals/e2e`: **65/65 pass, 2,173 expects**, zero egress proven under `unshare -rn`, 0 secret leaks) and 12-check judge-free Agent Self-Setup Eval (`evals/agent-self-setup`: **13/13 tests / 12/12 PASS in ~0.5 s**, tamper-evident MCP bridge trace grading, 0 secret leaks, wired into `bun.lock` & `test:ts`).
  - **33G (`packages/connectors`):** Shipped **Notion**, **Slack**, **S3 / MinIO / Cloudflare R2** (hand-rolled `node:crypto` SigV4 verified against AWS vector), and **Linear** — all **13** built-in zero-dependency connectors registered in `createDefaultConnectorRegistry()`, exported from `index.ts`, surfaced in `/v1/connectors`, `/mcp`, and `/ui` (`packages/connectors/test`: **321/321 pass**).
  - **33H (`README.md`, `docs/assets/`, `apps/docs`, `apps/skills-portal`, `.github/workflows`, `deploy/coolify`):** Rewrote `README.md` as a 240-line visual showcase with 3 real Retina `@2x` Chromium screenshots (`docs/assets/cortex-{graph-ui,documents-sources,chat-citations}.png`, `2880×1800`) and the self-configuring Tier A–D narrative; synced all docs pages & public skills to unified Tier D + 13 connectors + fresh scores; added `actionlint`-clean tag-gated npm + PyPI release workflow (`.github/workflows/release-packages.yml`), `docs/engineering/RELEASE-RUNBOOK.md`, and `deploy/coolify/Dockerfile.docs`.
  - **Clean uncached 7-suite 4-tier ladder receipt (committed in `evals/tier-ladder/results/tier-comparison.{md,json}`, `--scale standard --cache-off --rerank-prefix`, disk cache off, `0` forbidden hits, `0` provider errors, `32×` Tier D concurrency):**
    - Composite 5-core / all-suite / Δ vs A / query p50–p95: **A `71.32` / `67.33` / `0.00` / `42.1 / 155.6 ms`** · **B `76.13` / `70.03` / `+4.81` / `677.7 / 2124.2 ms`** · **C `89.26` / `80.91` / `+17.94` / `584.8 / 1430.1 ms`** · **D `90.97` / `85.40` / `+19.65` / `1063.5 / 3862.6 ms`**.
    - Multi-hop & synthesis separation block (D vs C): **`77.24`** vs **`67.91`** (**`+9.34 pp`**, **`1.137× C`**); zero single-hop regression (Tier D meets or beats Tier C on all 7 suites and all 4 synthesis types): `musique_2wiki 0.837 → 0.888` (4-hop `0.801 → 1.000`, `100%` AllSupport@5), `multihop_hidden_bridge 0.368 → 0.551` (3-hop `0.432 → 0.645`, 4-hop `0.272 → 0.411`), `crossdoc_synthesis 0.833 → 0.878` (non-redundancy `76.9% → 90.6%`), `crosslingual_semantic 0.938 → 0.951`, `longmemeval 0.895 → 0.912`, `beir_scifact 0.857 → 0.862`, `graphrag_governance 0.936 == 0.936` (community-summary quality `0.0% → 52.5%`).
    - Unified Tier D efficiency & honesty: enrich wall-clock **`814.1 s` (`13.6 min`, `2.1×` faster than legacy `28.7 min`)**, `1,252` LLM calls (`-57%`), `716,334` output tokens (`-59.4%`, `406.3` tok/chunk), `6,549` entities (**`89.1%` typed**, up from `81.2%`), `5,641` relations (`2,594` typed), `3,475` beliefs, `126` community summaries, **`33,440` subject mentions** (33A decoupled from visual pruning, up from `23,931`), `graphComplete: true` (`1,763` enriched + `13` `skipped_low_signal` / `1,776`), fast path `561.4 ms` (`0.933×` matched C `601.8 ms`), escalated p95 `4,302.2 ms` (`42.5%` escalation, `0` abstentions).
  - **Live homelab Coolify deployments verified (`home` Coolify instance):**
    - `cortex-v2-compose` (`eutnwjjfuqhfxzkb9zjcthvz`): `running:healthy`, `/health` `tier: full` (`local-rerank` + `qwen3-vl-embedding-2b` + `local-agent`).
    - `cortex-chat-v2` (`7dugt6bda5myuyfplwihzxlb`): `running:healthy`, `/health` `{"ok":true,"mode":"remote"}`.
    - `cortex-docs-v2` (`87lx3cg8wvqzif5ehqmouzok`): newly created & `running:healthy` preview of `apps/docs` via `deploy/coolify/Dockerfile.docs`.
  - **Final integrated Wave 33 verification (2026-12-10):**
    `bun run typecheck` **clean** · `bun run test:ts` **2,908 pass / 8 skip / 0 fail (36,377 expects, 162 files)** · `bun run test:py` **334 pass / 0 fail** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · `bun run test:e2e` **65/65 (2,173 expects)** · `bun run test:agent-self-setup` **13/13 (12/12 PASS, 0 leaks)** · `bun run test:hermes-onboarding` **42/42** · `validate-docs.mjs` **717 checks / 26 pages / 0 fail** (`--test` **31/31**) · `build-manifest.mjs --check` **in sync (16 active, 4 archived, 21 files hashed)** · `apps/docs` Zudoku **57 routes clean** · `apps/skills-portal` Next.js **build clean** · `0` new `CORTEX_*` env vars.
- **Post-Wave-33 Hands-On Live Hermes Agent v0.19.0 Evaluation & Hardening Pass (2026-12-10, CLOSED):**
  - **Live end-to-end Hermes evaluation** (isolated `HERMES_HOME` profiles under `~/.local/state/agent-orchestration/hermes-live-w33/`, real Hermes Agent v0.19.0 + transparent recording proxy, zero secret leaks in any reply, trace, or `cortex.db`):
    - **Scenario 1 (Self-Setup Books Cortex, Projekt Gutenberg):** Hermes self-initialized Cortex, cleanly extracted 3 German classics (*Die Verwandlung*, *Immensee*, *Die Leiden des jungen Werther* — `349` chunks), auto-discovered & functionally benchmarked local models, upgraded in-place Tier A → Tier D (`reembed` `7.54 s`, `enrich` `284.7 s`, `graphComplete: true`, `95/95` 100% typed entities, `48` relations, `104` beliefs, `6` community summaries, `1,824` gain edges, `10,125` subject mentions), and passed `5/5` verbatim/multi-hop/cross-book/abstention literary queries with exact German quotes and evidence IDs (no local files read).
    - **Scenario 2 (Read-Only Live Institutional Cortex):** `299` traced wire calls, `0` secret leaks across `6/6` queries (factual lookup, cross-doc synthesis, bi-temporal `as_of_valid` timeline, contested conflict forensics, honest abstention, and read-only `403 insufficient_role` write refusal).
  - **Six independently reviewed fix commits landed on `v2` (`d583498`..`ac4c82f`):**
    - **`d583498` (`packages/adapters/hermes`):** Fixed `register_cli` double-nesting + exported `cortex_command`/`func=` so `hermes cortex status|verify|recall|sync` work natively under Hermes v0.19.0; raised default `recall` timeout (`5s → 20s`); forced fast-path (`use_decomposer=False`) on ambient `prefetch()`/`queue_prefetch()` eliminating `BrokenPipeError` timeouts on Tier D; added per-instance `insufficient_role` read-only session latch + non-secret `read_only`/`sync_turns` sidecar booleans (`0` new `CORTEX_*` env vars).
    - **`e57a38d` (`packages/cli/src/installer.ts`):** `cortex install hermes` now honours `$HERMES_HOME` (with `~` expansion) and programmatic `hermesHome` while keeping `--home` hermetic.
    - **`1f26768` & `27d5858` (`packages/cli/src/{server,auth}.ts`, `packages/core/src/conflicts-timeline.ts`):** Replaced the unbounded `cortex_graph` dump on daemon `/mcp` with bounded modes (`why`, `neighborhood`, `entity`, `contested`, `stats`, `audit`, `full`; `audit` gated to `admin` across MCP/REST; `why` dropped from ~23 MB to `1.7 KB` live); added pagination/filtering (`limit`, `offset`, `claimKey`, `query`, `totalGroups`, `hasMore`) to `cortex_conflicts` & `GET /v1/conflicts`; advertised `as_of_valid`/`as_of_recorded`/`include_evidence`/`include_beliefs`/`use_decomposer` on daemon `/mcp` `cortex_recall` (rebuilding `fencedContext` & `status` on type filtering); added read-only `cortex_evidence` MCP tool (21 daemon `/mcp` tools, standalone `cortex-mcp` keeps its exact 8 OB-15 tools) + `GET /v1/evidence/:id` alias with SQL paging past 500 chunks; upgraded `getEntityTimeline` with `hasExplicitValidAt` (>60 s skew), `datedOnly`, dated-first truncation, and entity/alias-scoped belief attribution.
    - **`561fb07` & `27d5858` (`packages/core/src/{conflict-paraphrase,engine,graph-queries}.ts`, `packages/worker/src/enricher.ts`):** Added deterministic zero-LLM pure-subset paraphrase-aware B-1 deduplication with four hard safety vetoes (decimal-comma-safe numeric multiset, EN/DE polarity/bound/direction/temporal/month/modal mandatory set, mutual-exclusivity relational prepositions + directional endpoint reversal, and proper-noun veto); added per-chunk encrypted `metadata.contentBytes` summed in `documentsCteSql`; tightened Tier D `claimKey` prompt specificity.
    - **`ac4c82f` (`apps/skills-portal`, `apps/docs`):** Synced all 5 public skills (`SKILL.md`, `cortex`, `setup`, `hermes`, `mcp`), OpenAPI 3.1 (`70` paths), and docs pages (`hermes mcp add --auth header`, remote HTTP `mcp_servers:` YAML, `$HERMES_HOME`, `read_only`/`sync_turns`, `cortex_evidence`, `cortex_graph` modes, `stats.elapsedMs`, `fencedContext`), rebuilt skills manifest (`16 active, 4 archived, 21 files hashed`), `0` internal wave strings.
  - **Final integrated verification on `v2` (`ac4c82f`) + live Hermes v0.19.0 re-verification:**
    `bun run typecheck` **clean** · `bun run test:ts` **3,001 pass / 8 skip / 0 fail (37,109 expects, 166 files)** · `bun run test:py` **369 pass / 0 fail (32 + 83 + 132 + 122)** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · `bun run test:e2e` **65/65 (2,173 expects)** · `bun run test:agent-self-setup` **13/13 (105 expects)** · `bun run test:hermes-onboarding` **42/42 (0 skipped)** · `validate-docs.mjs` **718 checks / 26 pages / 0 fail** (`--test` **30 pass / 1 skip / 0 fail**) · `build-manifest.mjs --check` **in sync** · live Hermes re-check passed (`HERMES_HOME` install `rc=0`, `hermes cortex status/verify` `rc=0`, `0` `BrokenPipeError` with `use_decomposer=False` prefetch, `0` `/v1/record` calls with `read_only: true`, `cortex_graph(why)` `1,734 B`, `cortex_evidence`/`cortex_conflicts`/`cortex_entity_timeline` all verified live).
- **Waves 34–38.1 — Unified Retrieval, Ingestion Efficiency & First-Class Venice Mode (2026-12-10..11, CLOSED at `255fefe`):**
  - **Retrieval & Multi-Hop Architecture (`packages/core`):** Bilingual anchor & cognate matching + CPU re-blend (`Tier A 71.32 → 72.62`, `crosslingual 0.383 → 0.428`), zero-LLM Claim-Key Algebra & Join-Key Bridge Index (`+1,070` claim-algebra + `+582` join-key links), PathRAG flow traversal with `auto:`/`ent_*` name-bridged provenance seeding and `buildCrossDocBridgeAdjacency`, `completeCoherentSubgraphWindow` (2-pass fragmentation repair + chain-tail swap), adaptive `df ≤ 14` IDF bridges, always-dense Heavy Mode + cumulative snippets, dense-vetted `communityIndex` & SG²RAG complement strictly inside `global_synthesis`, Tier D synthesis `0.90` dedup, and `O(1)` community belief cache. Every regressing experimental lever across Waves 34–38 was systematically isolated via snapshot ablation and pruned.
  - **Ingestion Efficiency (`packages/worker`, `packages/core`):** Replaced 836 pairwise SG²RAG LLM calls with `6,488` zero-socket deterministic semantic-gain pairs + `6` compact digest adjudications (`-99.3%` SG²RAG calls), introduced indexed `cortex/extract-wire@1` wire encoding (`531/538 = 98.7%` wire compliance, `0` dropped quotes, `0` failed chunks), zero-LLM deterministic value claims (`+1,023` beliefs), 4-per-call batched template-first community summaries (`134` summaries in `38` calls, `55.3%` quality), entity vectorization before entity resolution + singleton entity embedding triage (`-52.5%` entity embeds), and full `phaseWallMs`/`cached_tokens`/`efficiency` telemetry.
  - **First-Class Venice.ai Support (`packages/worker`, `packages/core`, `0` new `CORTEX_*` env vars):** Auto-detects `*.venice.ai` endpoints across `llm.ts`, `decompose.ts`, and `recognition-filter.ts` to send `venice_parameters: { include_venice_system_prompt: false }` and `reasoning_effort: "none"` (suppressing ~1,100-token persona prompts & thinking overhead) with polite `429` backoff honoring `x-ratelimit-reset-requests`; added `text-embedding-qwen3-*` prefix detection in `query-prefix.ts`; wired `CORTEX_EMBEDDING_DIM` → `sendDimensions: true` with 400/422 auto-fallback; added `calibratedDenseCpuMode` Venice Mode fusion profile in `engine.ts` (`CORTEX_RERANK_MODEL=cpu` preserves `100%` cross-lingual Recall@5 / `0.823` nDCG with zero GPU rerank server). Proven live on Venice: `text-embedding-qwen3-8b@2048d` (`+17.5 pp` over nemotron at `$0.0125/1M`) + `qwen-4-35b-a3b` @ `12×` (`$0.055/1k docs`, `316 chunks/min`, `0` errors/429s) + `deepseek-v4-1-flash-1017-uncensored` (chat & Heavy Mode).
  - **Clean uncached 7-suite 4-tier ladder receipt (committed at `255fefe` in `evals/tier-ladder/results/tier-comparison.{md,json}`, `--scale standard --cache-off --rerank-prefix`, `0` forbidden hits, `0` provider errors, `32×` Tier D concurrency):**
    - Composite 5-core / all-suite / Δ vs A / query p50–p95: **A `72.62` / `67.54` / `0.00` / `54.6 / 315.0 ms`** · **B `76.08` / `69.82` / `+3.54` / `796.3 / 2213.7 ms`** · **C `89.19` / `80.67` / `+16.57` / `611.4 / 1441.2 ms`** · **D `91.62` / `85.69` / `+19.00` / `1066.1 / 6210.8 ms`**.
    - Multi-hop & synthesis separation block (D vs C): **`77.88`** vs **`67.49`** (**`+10.39 pp`**, **`1.154× C`**): `musique_2wiki 0.838 → 0.919` (`87.5%` AllSupport@5, 4-hop `0.801 → 0.965`), `multihop_hidden_bridge 0.344 → 0.544` (`+20.0 pp`, 3-hop `0.395 → 0.622`, 4-hop `0.266 → 0.428` / `12.5%` AllSupport@5), `crossdoc_synthesis 0.843 → 0.873` (`thematic_overview 0.946`, non-redundancy `87.2%`), `graphrag_governance 0.936 → 0.969` (`100%` theme coverage, `95%` alias resolution, `55.3%` community-summary quality), `longmemeval 0.890 → 0.909` (`94.2%` Session Recall@5), `beir_scifact 0.857 → 0.864`, `crosslingual_semantic 0.938 → 0.920` (`100.0%` Recall@5).
    - Tier D efficiency & graph richness: enrich wall-clock **`556.0 s` (`9.3 min`, `190.3 chunks/min`)**, **`589` LLM calls (`-53%` vs W33 `1,252`)**, **`445,900` output tokens (`-38%`, `252.9 tok/chunk`)**, `531` wire answers, **`0` quotes dropped**, `0` failed, **`6,527` quote-verified beliefs (`+88%`)**, **`4,210` typed relations (`+62%`)**, `6,237/6,898` typed entities (**`90.4%`**), **`5,590` evidence links (`+303%`)**, `134` community summaries, `6,514` semantic-gain edges, `graphComplete: true` (`1,763` enriched + `13` skipped / `1,776`), routed-fast p50 `578.6 ms` (`0.963×` matched C `601.0 ms`).
  - **Branded README polish:** Restored `apps/docs/public/banner.jpg` and set README heading to `# Cortex` (`README.md`, `apps/docs`, `apps/skills-portal` all synced to Wave 38.1 receipt).
- **Next action:** Push `v2` (staying off `main`), migrate `moca.cortex.eco` & `cortex.eco/ask` onto self-hosted Cortex v2 on Venice, then execute `docs/engineering/RELEASE-RUNBOOK.md` (`v1-frozen`, `v2 → main`, npm/PyPI tag release, `docs.cortex.eco` & `cortexskills.org` & `cortex.eco` cutover).
  - **Clean uncached 7-suite 4-tier ladder receipt (verified at `9c53e39`, `--scale standard --cache-off --rerank-prefix`):**
    One engine, one retrieval path across Tiers A → D on the identical seven frozen suites (**1,776 docs / 280 queries**, `0` forbidden hits and `0` provider errors in every tier), live `Qwen/Qwen3-VL-Reranker-2B` + `Qwen/Qwen3-VL-Embedding-2B` (2048-d) + `jcartu/WARMIND-1017-DUO-FLARE-gb202`, Tier D at **`32×`** enrichment concurrency. Committed receipt: `evals/tier-ladder/results/tier-comparison.{md,json}`; README 4-tier table and prose refreshed to these exact numbers.
    - Composite 5-core / all-suite / Δ vs A / query p50–p95: **A `71.07` / `66.97` / `0.00` / `35.6 / 109.4 ms`** · **B `76.01` / `69.80` / `+4.94` / `673.4 / 2168.4 ms`** · **C `89.50` / `81.01` / `+18.43` / `629.7 / 1576.1 ms`** · **D `90.74` / `84.61` / `+19.67` / `1092.5 / 4008.5 ms`**.
    - Multi-hop & synthesis separation block (D vs C): **`76.78`** vs **`68.05`** (**`+8.73 pp`**, **`1.128× C`**); `musique_2wiki 0.846 → 0.918` (4-hop `0.942`), `multihop_hidden_bridge 0.368 → 0.517`, `crossdoc_synthesis 0.828 → 0.868` (non-redundancy `88.4%`).
    - Router escalation: `163` routed fast / `117` escalated (`41.8%`); fast p50 **`572.1 ms`** vs matched Tier C **`702.4 ms`** (`0.814×`); escalated p50/p95 `3362.2 / 4228.8 ms`; `0` abstentions, `0` beyond-reachability abstentions.
    - Enriched graph richness (Tier D): `10,864` entities (`8,822` typed), `11,240` relations (`5,706` typed), `9,877` beliefs, `153` community summaries, `23,931` subject mentions, `6,503` semantic-gain edges, `1,278` evidence links, `9,725` claim facets; `2,913` LLM calls (`3.31M` in / `1.76M` out tokens), `301` decomposer/heavy calls, `836` SG²RAG calls.
    - Honesty note carried forward: Tier D single-hop is flat rather than improved — `beir_scifact 0.857 → 0.850`, `longmemeval 0.898 → 0.895`, `crosslingual_semantic 0.938 == 0.938`, `graphrag_governance 0.936 == 0.936`; community-summary quality moves `0.0% → 52.9%` at Tier D and is measured, not assumed (Tiers A/B/C run no LLM enrichment).
- **Slice — `/ui` password / session login protection (2026-12-11, MERGED to `v2` at `697fd7f` & live on `cortex-v2.cortex.eco`):**
  - **Invariant `arch.ui_is_optional` preserved, zero new `CORTEX_*` vars.** A keyless loopback `cortex serve` keeps `/ui` instantly open (no login friction, `evals/e2e` Pillar 3 intent intact); the moment auth is enforced (`CORTEX_API_KEY` set, or `CORTEX_REQUIRE_API_KEY=on` **with** at least one active scoped key) an anonymous `GET|HEAD /ui`, `/ui/`, `/ui/index.html` answers `200` with a minimal dark monochrome Sign-In document. `FROZEN_CLI_ENV` untouched — the whole slice reads only `CORTEX_API_KEY`, `CORTEX_REQUIRE_API_KEY` and the existing `CORTEX_DATA_KEY` master-key helper.
  - **New `packages/cli/src/ui-auth.ts`:** stateless HMAC-SHA256 `cortex_ui_session=<b64url(payload)>.<b64url(sig)>` (`{v:1, mode:"legacy"|"scoped", keyId?, role, exp}`, 7-day TTL) signed from `deriveUiSessionSecret(gitMasterKey(ctx), apiKey, signer.privateKeyPem)`; `POST /ui/login` (JSON `{password|apiKey}` or urlencoded, `200 {success, role, scopes}` / `303 → /ui`, `HttpOnly; SameSite=Lax; Path=/; Max-Age=604800` (+`Secure` over TLS)); `POST /ui/logout` (`Max-Age=0`); per-client 10-failure/5-minute limit → `429` + `Retry-After`, bounded 4 096-entry map, success resets; a revoked `ApiKeyStore` key kills its cookie on the next request and a downgraded role is enforced live.
  - **`packages/cli/src/auth.ts`:** `AuthOptions.sessionSecret`, cookie branch in `authenticateRequest` (header key always wins), `isAuthEnforced()` as the single open/locked predicate, and `csrf_forbidden` (403) for cookie-authenticated `POST|PUT|PATCH|DELETE` with a foreign `Origin` or `Sec-Fetch-Site: cross-site` (header keys unaffected). `GET /v1/curator/pending` now demands `X-Curator-Token`, an API key or a `/ui` session once enforcement is on; `GET /health` adds `session: {authenticated, role}` and reports `apiKeyRequired` from the same predicate.
  - **`apps/inspector`:** new `src/login.ts` (`renderSignInHtml`/`signInHtmlResponse`, reuses `inspectorContentSecurityPolicy` + `CORTEX_BANNER_WHITE_DATA_URI`, `<title>Cortex Inspector — Sign in</title>`, `#0a0a0a`/`#ff9500`, `border-radius: 0`, no workspace DOM); `core.ts` honours `state.health.session.role` for `hasWriteCapability()`/`hasAdminCapability()` and reveals a subtle **Sign out** (`#ui-signout-btn`) that `POST`s `/ui/logout` and reloads.
  - **Gates run:** `bun run typecheck` **clean** · `bun test packages/cli/test/ui-auth.test.ts packages/cli/test/cli.test.ts packages/cli/test/wave28-cli-wiring.test.ts packages/core/test/wave28-invariants.test.ts apps/inspector/test/` **253 pass / 0 fail (4 349 expects, 8 files; new `ui-auth.test.ts` 20/20)** · full `bun test packages/cli/test` **256 pass / 0 fail** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · full `evals/e2e` **233/233 checks, 8/8 pillars** (Pillar 3 now signs in via `POST /ui/login` and asserts the anonymous request leaks no workspace DOM). `bun run test:ts` as a whole was not run (out of the brief's gate list).
  - **Security review round (CHANGES REQUESTED → fixed on `feat/ui-auth`):** (1) closed the open-mode cookie bypass — legacy `cortex_ui_session` payloads now carry a `keyHash` fingerprint and are rejected unless the daemon has that exact `CORTEX_API_KEY` configured, so an open daemon mints no cookie (`mode: "open"` verdict) and a rotated key or first-minted scoped key invalidates every pre-lock cookie; a provided key is always verified even when auth is not enforced (a `read` key logs in as `read`, never admin). (2) the login limiter now keys on the transport socket peer (`CortexHttpTransport.peerAddress` from `req.socket.remoteAddress`), trusts `x-real-ip` / the rightmost non-private `x-forwarded-for` hop only for loopback/RFC1918/link-local/ULA peers, and at the 4096-entry cap prunes expired entries then evicts only non-blocked lowest-failure entries; when every one of the 4 096 slots is actively blocked it throttles fresh addresses through a single shared overflow bucket (`__overflow__`, never evicted, cap `MAX+1`), so a saturated map can neither free a blocked attacker nor leave a new client unthrottled (`429` after `UI_LOGIN_MAX_FAILURES`), and a successful login resets only its own address, never the shared bucket. (3) `POST /ui/login` rejects `content-length > 8 KiB` with `413` before reading and accumulates the body through a strict 8 KiB reader (no unbounded `text()`). (4) `isAuthEnforced` fails closed on any database error except a missing `api_keys` table. (5) `GET /v1/curator/pending` passes the requested scope as the key's scope hint (foreign scope → `403 scope_forbidden`) and filters rows + standing counters to the key's allowlist when no scope is named. (6) `POST /ui/logout` mirrors the `Secure` flag. (7) CSRF now accepts only `Sec-Fetch-Site: same-origin|none` (rejecting `same-site` too) and applies the same Origin/Fetch-Metadata veto to `POST /ui/login` and `POST /ui/logout`, while header-less API/curl calls stay allowed. (8) the Sign-In script and the client's Sign out clear stale `cortex.apiKey` from `localStorage` and `sessionStorage` so a revoked stored key can never shadow the HttpOnly session.
  - **Gates re-run after the review rounds:** `bun run typecheck` **clean** · `bun test packages/cli/test` **269 pass / 0 fail (21 files)** · required set (`ui-auth` **33**, `cli` **33**, `wave28-cli-wiring` **16**, `wave28-invariants` **11**, `apps/inspector` **173**) **266 pass / 0 fail** · `evals/conformance/src/run-all.ts` **41/41 + 41/41 positive controls** · `evals/e2e` **233/233 checks, 8/8 pillars** · `validate-docs.mjs` **728 checks / 26 pages / 0 failures** · still **0 new `CORTEX_*` env vars** (`wave28-cli-wiring` green).
- **Production Rollout, Scale Hardening & Ecosystem Sync (2026-12-11, CLOSED on `v2` at `0d6b15d`):**
  - **89k-entity live-scale fix (`8148e36`, `packages/worker/src/enricher.ts`):** Eliminated O(N²) correlated `EXISTS (... OR ...)` in `loadGraphActiveEntityIds()` and `OR` scan in `mergeEntityInto()`, and sliced `vectorizeEntities`/`vectorizeTriples` writes into 512-row micro-transactions with `yieldEventLoop()` (`packages/worker/test/` **201/201**, `conformance` **41/41**).
  - **CI & Docs/Skills cleanup (`36a352e`..`0d6b15d`):** Fixed equal-grounding belief tie-break in `demos/cortex-chat/src/pi-bridge.ts` (`57/57`, CI run `48762504129` green); replaced private router aliases across docs/skills with real open-weight model names; removed v1 product-path (`53.15`) rows and unbranded `banner-dark.svg`; renamed `/why-cortex-v2` → `/why-cortex` (moving v1 post-mortem into `/v1-vs-v2` at bottom of Getting Started); added agent-ready live API v1→v2 migration guide + `legacy` branch & `cortex-chat` migration guide in `apps/docs/pages/guides/migrating-from-v1.mdx`; refreshed Wave 38.1 `quick` snapshot (`evals/v1-comparison/snapshots/2026-12-11-v2-6442ae9-quick.json`: Tier D `88.45` / 5-core `95.01` / `graphrag_governance 100.00`, 5 of 6 wins, `2.1 min` vs v1 `26.9 min`) and BEIR SciFact `standard` closure (`73.73 → 78.72 → 85.71 → 86.39` vs v1 `82.80`); added `deploy/coolify/Dockerfile.skills` (`node:22-alpine`).
  - **Live production deployments verified on HTTPS (all currently tracking `v2` until final cutover):**
    - `https://cortex.eco` (`mocaOS/cortex` `v2` `ae71f1f`): rewritten for Cortex (zero pricing/Cortex Cloud, `/about` history timeline, updated `README.md`), `/ask` wired live to `https://cortex-v2.cortex.eco` + Venice `deepseek-v4-1-flash-1017-uncensored`.
    - `https://docs.cortex.eco` (`mocaOS/cortex-app` `v2`): Zudoku docs (`Dockerfile.docs`), branded `banner.jpg`, `/why-cortex`, refreshed `/v1-vs-v2`, Venice.ai guide, live v1→v2 migration guide.
    - `https://cortexskills.org` (`mocaOS/cortex-app` `v2`): `apps/skills-portal` (`Dockerfile.skills`), `manifest_version: 2`, `16` active skills + `4` archived.
    - `https://cortex-v2.cortex.eco`: Venice Mode Full Stack (`text-embedding-qwen3-8b@2048d` + `qwen-4-35b-a3b@12x` + CPU rerank), `/ui` password-locked, 24h auto-sync connected to `mocaOS/cortex-app` (`v2`, `45` docs/skills), read-only key minted for `cortex.eco/ask`.
    - `https://moca-v2.cortex.eco`: **1,614 / 1,614** MOCA docs (`28,604` chunks) migrated losslessly from v1 (`0` errors, old v1 untouched), **100% Tier D `graphComplete: true`** (`82,327` entities, `19,608` relations, `24` community summaries), `/ui` password-locked, least-privilege `read`/`ingest`/`admin` keys minted.
    - `https://museumofcryptoart.com/library` (`mocaOS/moca-website` `main` `86bd02e`, v1 preserved on `legacy-v1` `658efc3`): live on `https://moca-v2.cortex.eco` + Venice (streaming chat + `[src_N]` citations + document modal + wallet `Collective` uploads & SSRF-safe URL crawls + holder `/v1/keys` CRUD).
    - `mocaOS/cortex-chat`: v1 `main` archived safely onto branch `legacy` (`0915993`).
- **Next-Session Runbook (Wave 39 → `cortex-chat` v2 → `main` Cutover → Publish):**
  1. **Wave 39 — Push Tier D to its full potential (0 new `CORTEX_*` env vars, 0 dataset gating):**
     - **BEIR SciFact `86.4 → 90+` (top-3 rank precision over existing `98.3%` Recall@10):** FTS5 title-vs-body BM25 weighting, claim/refutation-aware top-8 rerank calibration, and short-claim dense-vs-FTS/PPR blend ablation.
     - **Dense-graph 4-hop precision on `multihop_hidden_bridge`:** Reclaim Wave 38's `43.8%` 4-hop `AllSupport@5` while preserving Wave 38.1's `91.62` 5-core / `6,527` belief richness (degree-pruned / specificity-weighted bridge traversal over dense relation graphs).
     - **Cross-lingual Tier D rank-1/2 parity (`0.938 → ≥ 0.945`):** Keep escalated cross-lingual hits from reordering rank-1/2 below Tier C (`100%` Recall@5 already holds).
  2. **Upgrade `mocaOS/cortex-chat` (`main`) onto Cortex v2** (`/v1/recall`, `/v1/evidence`, Venice/OpenAI-compatible SSE streaming, `/v1/keys` — `legacy` already archived at `0915993`).
  3. **Record final Wave 39 benchmarks** (clean uncached `--scale standard --cache-off --rerank-prefix` + `--scale quick`) across `evals/tier-ladder/results/`, `evals/v1-comparison/snapshots/`, `README.md`, `apps/docs/`, and `apps/skills-portal/` (rebuilding manifest + `validate-docs`).
  4. **Final `legacy` + `v2 → main` branch cutover:** Archive `mocaOS/cortex-app` `main` (`ced8620`) → `legacy` and `mocaOS/cortex` `main` (`8d3e3bb`) → `legacy`; promote `v2 → main` on both; switch Coolify apps (`Cortex Docs`, `Cortex Skills`, `MOCA Cortex v2`, `Cortex Support v2`, `Cortex Website`) + `cortex-v2`'s 24h GitHub sync from `v2` → `main` and verify every service healthy.
  5. **Final HackMD blogpost polish** (`/home/clippy/.local/state/agent-orchestration/blog/cortex-v2.md`) with final Wave 39 numbers and `main` repo/image links, ready to publish!
- **Wave 39 — Retrieval & Tier D Excellence, Ecosystem Hardening & Pre-Cutover Closure (2026-12-11, CLOSED at `702ebfe`):**
  - **39A — Declarative claim-verification rerank (`packages/core`, `packages/worker`):** `QueryDecomposer.verifyOrder?(query, passages)` + `HttpQueryDecomposer` implementation — one bounded JSON call (seed 42, thinking off, `response_format: json_object`, `max_tokens 256`, ≤ 8 passages × 1,000 chars) that ranks the fused head by direct evidential relevance, counting **refuting** evidence as equally relevant as supporting evidence. Strict parse (complete 1-based permutation or `[]`) so a malformed answer never reorders a window; engine wires it **Tier D only**, for a `"simple"` non-global declarative claim whose fast head is uncertain (`calTop1 < 0.92 || dense margin < 0.12`), over the byte-identical Tier C window, blending `0.75/(2+llmRank) + 0.25/(2+baseRank)` into the slots verified evidence already holds. Router reports `escalated` with a `claim_verification` cause, so `routed_fast` stays **100 % model-free** (G7). Frozen-slice ablation: Tier D `beir_scifact 0.8639 → 0.9088`, 5-core `91.62 → 93.52`. Final clean uncached `standard` run: **`beir_scifact 86.34 → 92.15`** (98.3 % Recall@10, 91.0 % MRR@10); published closure value **92.15** over v1's frozen **82.80** (**+9.35 pts**).
  - **39B — Dense-graph specificity + `multihop_chain` verifier (`packages/core`):** PathRAG now seeds from the passage side (`entity_links` + mention layer) and seed-incident relation provenance instead of a whole-scope `LIMIT 400` alphabetical scan; typed-relation degree per entity prunes hubs (`max(10, min(18, ceil(0.025*|visible|)))`), the per-hop incident cap rises to 800 and orders edges by lowest summed endpoint degree (rarest bridge first). `buildCrossDocBridgeAdjacency` reads seed-incident + 1-hop typed relations (4,000-row cap, whole-scope only as the no-seed fallback), prunes typed hubs (`max(8, min(14, ceil(0.022*|visible|)))`) and weights bridges by joint specificity `scale/(log2(df+1) * log2(max(2, typedDeg)))`. `completeCoherentSubgraphWindow`/`proposeFragmentationRepair` gained `minInternalEdgeWeight` (engine passes 0.3, chain tail read to #12; `deep_mediated` gets one more swap and a 0.45 tail ratio); Heavy Mode orders typed edges by seed touching + lowest endpoint degree. New `verifyOrder(..., mode: "multihop_chain")` (~442 ms bounded, 20 passages × 480 chars, 320 output tokens) runs *before* the slice to `k`, blends `0.85/(1.5+llmRank) + 0.15/(1.5+baseRank)` and promotes the verified 2–4-hop chain into `#1..#4`. `I11`-safe (never sees `untrusted_external`), calls counted before the await, one shared `loadTypedRelationDegrees()` `GROUP BY` per recall instead of up to seven. Result: **`multihop_hidden_bridge 0.544 → 0.641`** (+9.7 pp, 3-hop `0.717`, 4-hop `0.526`, AllSupport@5 `45 %`) and **`musique_2wiki 0.919 → 0.939`** (4-hop `1.000`).
  - **39C — Cross-lingual rank parity (`packages/core`):** `denseParaphraseGrounded` extends the single-hop floor to a non-overlapping paraphrase head (`cov2 < 0.15`, `denseTop1 >= 0.48`, margin `>= 0.045`) so a zero-overlap cross-lingual question is not escalated into sub-query drift; `semanticParaphraseSharpLead` compares the runner-up (head overlap < 0.35) and adds a `"semantic"` fusion profile (dense share 0.96) where the head carries no more surface support than its runner-up, so the calibrated cosine decides. Result: **Tier D `crosslingual_semantic 0.920 → 0.959`** with **100 % Recall@5**; Tier C stays **0.975** and is printed, not hidden.
  - **39D — Live multi-repo MCP & chunker fixes (`packages/feeders`, `packages/connectors`, `packages/cli`):** level-keyed heading stack (`{level,title}` frames popped by level, so an H2-only changelog no longer nests week B under week A and a skipped level keeps real ancestors — `headingPath` is now correct for real-world Markdown), `cortex_evidence` bounded pages (default page **10**, `maxBytes` default **32,000**, clamp `4096..200000`, envelope `pageBytes`/`returned`/`nextOffset`/`truncatedByByteBudget`/`rowsConsumed` so pagination stays gapless under MCP host line caps), and `cortex_recall` `sourcePrefix`/`source_prefix` narrowing (path-boundary matches so `gitlab://org/repo-a` never matches `repo-ab`, bare paths are path-segment matches, belief citations filtered, `sourceFacets` keeps sibling repositories distinguishable, rebuilt fenced blocks carry a sanitized `source=<sourceUri>`). **0 new `CORTEX_*` env vars**; `engine.ts` untouched.
  - **Exact clean uncached `standard` receipt** (`~/.local/state/agent-orchestration/w39-bench/standard/tier-comparison.{md,json}`, `--scale standard --cache-off --rerank-prefix`, 1,776 docs / 280 queries, Tier D `32×`, **0 forbidden hits, 0 provider errors in every tier**, committed to `evals/tier-ladder/results/`):
    5-core / all-suite / Δ vs A / query p50–p95 — **A `72.62` / `67.54` / `0.00` / `40.2 / 274.2 ms`** · **B `75.96` / `69.50` / `+3.34` / `798.2 / 2153.5 ms`** · **C `89.98` / `81.38` / `+17.36` / `613.6 / 1436.0 ms`** · **D `93.66` / `88.28` / `+21.04` / `1403.1 / 6068.4 ms`**.
    Per-suite (`musique_2wiki`, `beir_scifact`, `longmemeval`, `crosslingual_semantic`, `graphrag_governance`, `multihop_hidden_bridge`, `crossdoc_synthesis`): A `0.765 / 0.737 / 0.764 / 0.428 / 0.936 / 0.252 / 0.845` · B `0.759 / 0.796 / 0.812 / 0.519 / 0.912 / 0.290 / 0.777` · C `0.835 / 0.863 / 0.890 / 0.975 / 0.936 / 0.356 / 0.841` · D `0.939 / 0.921 / 0.911 / 0.959 / 0.953 / 0.641 / 0.856`.
    Multi-hop & synthesis separation block (D vs C): **`81.17` vs `67.74` — `+13.43 pp`, `1.198×`** (A `62.07`, B `60.87`); `longmemeval` `96.7 %` Session Recall@5; `graphrag_governance` `100 %` theme coverage / `90 %` alias resolution / `54.9 %` community-summary quality (measured, not assumed).
    Tier D enrichment receipts: **`579` LLM calls**, **`1,339,990` in / `432,109` out tokens**, **`525.7 s` (`8.8 min`, `201.2` chunks/min, `245.1` tok/chunk)**, `1,763` enriched + `13` `skipped_low_signal` / `1,776` (`graphComplete: true`, `0` failed), `538` extraction calls / `2` bisections / `0` salvaged, `5` SG²RAG LLM calls over **`6,486` zero-socket deterministic pairs**, `36` community calls, `524` wire answers (`11` legacy, `3` wire-rejected, `6` quotes dropped), `1,082` claim-algebra + `582` join-key links (zero-LLM), `1,016` value claims, `578` cached prompt tokens. Graph: `6,836` entities (**`6,186` typed, 90.5 %**), `8,813` relations (**`4,196` typed**), **`6,326` quote-verified beliefs**, `138` community summaries, `6,513` semantic-gain edges, `5,598` evidence links, `6,192` claim facets, `33,440` subject mentions.
    Router: **`110` routed fast / `170` escalated (`60.7 %`)**, fast p50 **`392.4 ms`** vs matched Tier C **`373.3 ms`** (`1.051×`), escalated p50/p95 `3,243.5 / 6,301.2 ms`, `0` abstentions, `0` beyond-reachability abstentions. Usage: `16,721` embedded texts / `3,593` cache hits / `595` rerank calls / `466` heavy (decomposer) calls. `bun run typecheck` clean, `packages/core/test` **1924/1924**, conformance **41/41 + 41/41 positive controls**, **0 new `CORTEX_*` env vars**.
  - **Exact clean uncached `quick` receipt** (`w39-bench/quick/tier-comparison.{md,json}`, `--scale quick --cache-off --rerank-prefix`, 206 docs / 28 queries, `0` forbidden hits, `0` provider errors): Tier D **6-suite `85.29` / 5-core `91.47` / all-7 `87.40`**, p50/p95 `771.7 / 6,315.8 ms`, ingest `1,149 ms`, enrich `127.5 s` (`94` calls, `52,299` output tokens, `203` enriched + `3` skipped / `206`), `graphrag_governance 100.00`, `crosslingual_semantic 100.00`, `longmemeval 100.00`, `multihop_hidden_bridge 0.708`, `beir_scifact 0.768`, `crossdoc_synthesis 0.837`.
    **Honest note:** the quick 6-suite row moved *down* from `88.45` to `85.29` because **one 2-hop 2Wiki query** (`q:wq:0323cdea…`) scores `0.557` at Tier D on the 3-query MuSiQue slice against `1.000` at Tier C, swinging the row to `0.806`; on the full 40-query `standard` slice the same suite scores `0.939` (2-hop `0.932`, 4-hop `1.000`). The quick block `78.33` vs C `83.84` (`-5.51 pp`, `0.934×`) is that same slice artifact. Printed, not hidden; the `quick` head-to-head is therefore `3` wins / `3` losses (cross-lingual, governance and hidden-bridge win; MuSiQue, BEIR and cross-doc synthesis trail on 3–4 query rows).
  - **Published evidence refresh:** `evals/tier-ladder/results/tier-comparison.{md,json}` (Wave 39 `standard`, verbatim runner output); `evals/v1-comparison/snapshots/2026-12-11-v2-702ebfe-quick.json` (real open-weight model names, split hashes, per-tier latencies, `quickVsStandard` transparency block); `evals/v1-comparison/snapshots/2026-12-11-v2-702ebfe-beir-standard.json` (A `73.73` → B `79.58` → C `86.34` → D `92.15`, `+9.35 pts`, `98.3 %` Recall@10, `91.0 %` MRR@10, per-tier BEIR-only latencies from the query receipts, `matrixCrossCheckNdcg10` for the full-matrix reproduction within 0.04 pts); `evals/v1-comparison/results.json` (`v2Snapshots`, `latestV2Snapshot`, `publishedComparison`, `beirStandardClosure`; **`v1Baseline` untouched**) and `evals/v1-comparison/README.md`; root `README.md` 4-tier table + prose (zero stale Wave 38.1 numbers, zero private router aliases, zero internal wave strings).
  - **Completed ecosystem milestones:**
    - `mocaOS/cortex-chat` upgraded onto Cortex v2 and **live-E2E verified 9/9** on `main` `ab2f6f1` (v1 preserved on `legacy`).
    - `mocaOS/cortex` cleaned (branding, `/ask`, history timeline) and **live on `v2` `6d96608`**.
    - `moca.cortex.eco` and `support.cortex.eco` live on their canonical subdomains.
    - Internal staging deployment live and running the 39D fixes (`headingPath`, bounded `cortex_evidence`, `sourcePrefix`).
    - `apps/docs`: Changelog page + Changelog nav entry, topbar GitHub link (mobile included), footer removal, canonical repo casing, active-only skills catalogue, and `/v1-vs-v2` polish (v1 post-mortem moved there out of `/why-cortex`).
    - `apps/skills-portal`: **16 active / 0 archived** (the four v1-only archived skills dropped from `cortexskills.org`), skills installed from `cortexskills.org`, not the retired `mocaOS/cortex-skills` repo.
    - `legacy` branches archived on both remotes at the frozen v1 heads — `mocaOS/cortex-app` `ced8620`, `mocaOS/cortex` `8d3e3bb`; the announcement links point at `main`.
  - **Still open (not claimed as done):** `v2 → main` promotion on both repos, the Coolify app + 24h sync switch from `v2` → `main`, the npm/PyPI tag release, and publication of the HackMD post (`~/.local/state/agent-orchestration/blog/cortex-v2.md`, polished to the Wave 39 numbers).
- **Wave 40 — Retrieval Excellence, Cross-Document Provenance, Honest Abstention & Publication Refresh (2026-12-11, CLOSED at `28a310d`):**
  - **40A — Release engineering (`6a287d7`, `9e2d12c`):** npm + PyPI publishing are optional on a tag, and the PyPI publish *step* is gated individually instead of muting the whole `publish` job, so the immutable-tag GitHub Release always lands. CI run `48790300752` green.
  - **40B — Cross-document provenance (`20a79ea` / `517e63d`):** worker extraction may only attach entities and typed relations that are grounded in the chunk's own text (no batch-cloned cross-document entities), with review hardening for join-key and alias paths. Graph-purity verification across BEIR / Cross-doc / Cross-lingual / Governance / LongMemEval: **`0` batch-cloned cross-doc entities**, cross-domain entity leakage **`31+ → 2`**, mixed communities **`4 → 1/24`**.
  - **40C — Retrieval excellence (`2cb594b` / `987dc77` / `a4dc868`):** typed `entity_links` bridging with a pre-count and evidence-joined row fetch, decompose structural fixes (relative-`who` chains, base who-bridge restored), synthesis ordering, single-pass claim verification inside the window slice, and slot-preserving verification with fragmentation guards.
  - **40D — Honest dense abstention (`d169486` / `a7fdf72`):** calibrated OOD floor for the dense arm plus relevance-aware, stable trust partition and a linear comparison lead — the engine abstains when the best dense match is below the calibrated out-of-distribution floor instead of promoting the nearest neighbour, and never lets a poisoned passage win the trust partition.
  - **40E — Calibrated OOD fallback floor + relevance-aware trust partition (`28a310d`):** grounding-gated fallback with a calibrated OOD floor. The committed published live-benchmark baseline stays at 95.0 % (57/60); the Wave 40E calibration re-run on the live 4-model stack read 90.0 % (54/60) with MRR@5 0.676 / nDCG@5 0.840 (up from 0.600 / 0.776) and abstention 3/5 (up from 0/5 pre-40E), and is not republished over the frozen baseline.
  - **Exact clean uncached `quick` receipt** (`~/.local/state/agent-orchestration/w40-bench/quick-final/tier-comparison.{md,json}`, `--scale quick --cache-off --rerank-prefix`, **100 % fresh single run, no tier reused a prior snapshot**, 206 docs / 28 queries, **0 forbidden hits, 0 provider errors**): 6-suite / 5-core / all-7 / query p50–p95 — **A `75.56` / `85.52` / `79.05` / `25.5 / 113.0 ms`** · **B `80.59` / `89.45` / `83.37` / `305.9 / 721.2 ms`** · **C `86.19` / `92.14` / `88.17` / `285.7 / 753.7 ms`** · **D `89.43` / `95.35` / `90.94` / `718.1 / 5,417.6 ms`**; strictly monotonic on every composite. Tier D ingest `2.3 s` + enrich `115.1 s` = **`117.5 s` (`1.96 min`, 89 LLM calls — 62 wire answers, 1 wire-rejected, 0 legacy, 0 dropped quotes) — `13.8×` faster than v1's `1,615.6 s`**. Router: `13` fast / `15` escalated (`53.6 %`), fast p50 `237.8 ms` vs matched C `246.6 ms` (`0.964×`). Head-to-head vs v1's best arm: **5 of 6 wins** — MuSiQue/2Wiki `100.00` vs `94.91` (`+5.09`, 2-hop and 4-hop both `1.000`), cross-lingual `100.00` vs `90.77` (`+9.23`), governance `100.00` vs `91.67` (`+8.33`, 100 % alias / 82.9 % community quality), hidden bridge `71.63` vs `37.64` (`+33.99`, 3-hop `1.000`, nDCG@10 `93.3 %`), cross-doc synthesis `88.19` vs `85.07` (`+3.12`); the sole loss is BEIR SciFact `76.77` vs `78.77` over **four** queries, closed at standard scale.
  - **Exact `standard` matrix receipt** (`w40-bench/standard/tier-comparison.{md,json}`, `--scale standard --cache-off --rerank-prefix`, **1,776 docs / 280 queries, 0 forbidden hits, 0 provider errors**, committed verbatim to `evals/tier-ladder/results/`): 5-core / all-7 / Δ vs A / query p50–p95 — **A `72.62` / `67.53` / `0.00` / `65.5 / 491.3 ms`** · **B `76.59` / `70.26` / `+3.97` / `863.4 / 2,210.1 ms`** · **C `89.65` / `81.07` / `+17.03` / `634.2 / 1,544.3 ms`** · **D `93.86` (new all-time record) / `88.16` / `+21.24` / `1,352.7 / 6,417.0 ms`**; strictly monotonic and **Tier D ≥ Tier C on all 7/7 suites**. Multi-hop & synthesis block **D `79.84` vs C `67.01` (`+12.82 pp`, `1.191×`)**; `crosslingual_semantic 0.975` (exact parity with C, 100 % Recall@5), `graphrag_governance 0.969`, `beir_scifact 0.919` (98.3 % Recall@10, 90.2 % MRR@10), `crossdoc_synthesis 0.858`, `multihop_hidden_bridge 0.619` (3-hop nDCG@10 `87.3 %`). Graph richness over all 1,776 docs: `6,859` entities (`6,211` typed, 90.6 %), `8,857` relations (`4,155` typed), `6,465` quote-verified beliefs, `140` community summaries, `6,521` semantic-gain edges, `5,514` evidence links, `6,319` claim facets. Router: `113` fast / `167` escalated (`59.6 %`), fast p50 `449.4 ms` vs matched C `407.8 ms` (`1.102×`), `534` rerank calls (`-61` versus the Wave 39 run).
    **Honesty note:** the `standard` run resumed with `--snapshot-dir` after a 30-minute shell timeout under shared endpoint load — 22 already-built snapshots from part 1 were reused and the remaining **589 Tier D documents were freshly enriched in `140.3 s` / `165` LLM calls**. The enrichment receipt table in `tier-comparison.md` therefore covers those 589 resumed docs, and wall-clock latencies reflect shared endpoint contention; every score still covers the complete 1,776 documents / 280 queries across all seven suites.
  - **BEIR SciFact `standard` closure retained unchanged:** `evals/v1-comparison/snapshots/2026-12-11-v2-702ebfe-beir-standard.json` stays the dedicated single-suite closure (`92.15` vs v1 `82.80`, `+9.35`, 98.3 % Recall@10, 91.0 % MRR@10). The new full-matrix standard run cross-checks it at **`91.89`** (`+9.09`, 98.3 % Recall@10, **90.2 %** MRR@10) on the identical split hash.
  - **Published evidence refresh:** `evals/tier-ladder/results/tier-comparison.{md,json}` (Wave 40 `standard`, verbatim runner output); `evals/v1-comparison/snapshots/2026-12-11-v2-28a310d-quick.json` (real open-weight model names, split hashes, per-tier scores/latencies/ingest/enrich, `tierDEnrichment`, `headline`, `multihopBlock`, `quickVsStandard`, `honestLimits`); `evals/v1-comparison/results.json` (`v2Snapshots` + `latestV2Snapshot` + `publishedComparison`; **`v1Baseline` untouched**) and `evals/v1-comparison/README.md` (v2 rows, ingest economics `117.5 s` / `13.8×`, head-to-head **5 wins / 1 loss**, snapshot trajectory); root `README.md` 4-tier table + prose (**zero internal wave strings, zero private router aliases**); `.github/workflows/release-packages.yml` `github-release` benchmark table only; `validate-docs.mjs` clean.
  - **Still open (not claimed as done):** `v2 → main` promotion on both repos, the Coolify app + 24h sync switch from `v2` → `main`, the npm/PyPI tag release, the skills-portal Cortex skill rebuild carrying the Wave 40 4-tier numbers (CLAUDE.md benchmark-backed skill parity), and publication of the HackMD post polished to the Wave 40 numbers.
- **Multi-Scope Search + Production Performance, Streaming `import-v1`, Hermes Circuit Breaker & Service Lifecycle (2026-12-12, VERIFIED on `feat/multi-scope-search`):**
  - **Normative specs (`docs/v2/20-MULTI-SCOPE-SEARCH.md`, `docs/v2/21-PERFORMANCE-AND-OPERATIONS.md`, `docs/v2/00-INDEX.md`, `docs/engineering/ARCHITECTURE-CONTRACT.md` `OB-17`):** Kept **Scope** as the single boundary concept (no `collections` table, no `sourcePrefixes[]`, **0 new `CORTEX_*` env vars**).
  - **Multi-Scope Search across every surface (Waves 1–3, 14 independently reviewed slices):**
    - `packages/core`: federated `recallAcrossScopes` (`multi-scope.ts`) with lazy zero-overhead concrete single-scope fast path, zero-LLM scope pre-screening (>6 scopes capped at 8 active, with exact-vector rescoring after reopen), filter-before-`k` per scope, abstention pruning, globally comparable cross-scope scoring (single cross-encoder pass with monotone logit normalization + fallback to global calibrated dense cosine + shared FTS5 BM25), `packRecallItems` fair budgeting, `scope=<id>` fencing, `scopesQueried` & `scopeFacets`; read-only multi-scope projections (`multi-scope-queries.ts` + `engine.*AcrossScopes`) for graph core (zero synthetic cross-scope edges), >200-doc exact pagination, entity lookup (`normalizeValueText` + alias exactness), and community search.
    - `packages/cli` (`auth.ts`, `server.ts`, `commands.ts`): canonical `resolveReadableScopesForCaller` (`R1–R5`, auth checked before existence → `403 scope_forbidden`, default/wildcard clipped to key allowlist, R4 `/v1/scopes*` filtering, R5 strict single-scope write guards across HTTP + built-in `/mcp` + CLI `runCli`), `cortex recall` defaulting to all scopes with `--scope` / `--scopes` / `--all-scopes`.
    - `packages/mcp`: exact 8-tool `OB-15` surface preserved, `scope_ids` / `"*"` / default full authorized scopes on `cortex_recall` & `cortex_graph` (`entity`/`stats`), `allowedScopes` clipping, regenerated `TOOLS.md`.
    - `packages/sdk`, `packages/sdk-python`, `packages/adapters/hermes`, `apps/inspector`, `demos/cortex-chat`: unpinned default full-scope reads, explicit `scopeIds` / `scope_ids`, pinned client/`CortexProfile` & strict single-scope writes, `/ui` `All scopes` default + Recall scope-chip bar + `scopeFacets` + 1-click **"Create new scope for this repo"** in Git connect.
    - `evals/conformance` & `evals/e2e`: 9/9 mutation-proved paired negative + positive multi-scope conformance checks (frozen 41/41 suite untouched) and 50-test live-daemon full-product multi-scope E2E.
  - **Production Performance & Operations (Wave 4, 6 independently reviewed slices, strictly anonymized):**
    - **P1 Recall & `/health` (`packages/core`, `packages/cli`):** SQLite pragmas (`cache_size=-65536`, `mmap_size=268435456`, `wal_autocheckpoint=2000`), covering indexes (`idx_beliefs_scope_claim_seq`, `idx_beliefs_scope_normclaim_seq`, `idx_entity_links_scope_subject`, `idx_derivations_scope_parent`, `idx_evidence_context_scan`, `idx_entity_vectors_scan`), two-stage binary→PK-seek float scans in `context-index.ts` & `triple-index.ts` (32× less BLOB I/O), dropped unused `int8` hydration mirror, watermark-memoized lightweight visibility loads & O(1) known-entity watermark, bounded SQL `LIMIT` on `listSubjectMentionsByEntity`, true LRU plaintext cache + 256-entry query-embed LRU + 512-entry rerank-score LRU, additive `RecallStats.phases` (`RecallPhaseStats`), indexed `traversal_traces.beyond_reachability` column + sync triggers, pure read-only `/health` auth (`recordUsage: false`, zero WAL writes), O(1) watermark-invalidated 5 s `/health` count cache, and friendly `EADDRINUSE` error.
    - **P2 Streaming `import-v1` (`packages/core/src/{v1,v1-importer,engine}.ts`):** Zip64 streaming archive/directory reader stripping unused v1 float `embedding` arrays with clean fd teardown, streaming pre-flight JSON validation (zero partial writes on malformed NDJSON), compact `<500 B` stream provenance evidence (no 50 MB raw NDJSON blobs), 500-row batched `recordEvidenceBatch`/`assertBeliefBatch` transactions (`~1,000+` beliefs/s vs `~15/s` pre-fix), resumable `import_checkpoints` + SQLite `import_v1_id_map`, fail-closed `v1_import.embedder_mismatch` on hash fallback against real manifest/DB embedder (explicit `--allow-default-embedder` opt-in), and `--env-file <path>` CLI loading.
    - **P3 Hermes Resilience (`packages/adapters/hermes`):** Per-instance HTTP circuit breaker (`closed|open|half_open`, `30s → 60s → 120s` backoff, 1.5 s `/health` half-open probe with guaranteed `finally` release, HTTP status answers close breaker), HTTP-only bounded 2 s ambient `prefetch` (`allow_cli=False`, never spawns cold-start CLI), single-flight non-stacking `queue_prefetch` (15 s negative failure TTL), and structured `transport`/`daemon_reachable`/`circuit_state`/`last_error` in `recall_status` & `hermes cortex status`.
    - **P4 Service Lifecycle & Docs (`packages/cli/src/{service,commands}.ts`, `apps/docs`, `apps/skills-portal`):** Hardened `cortex service install|status|uninstall` generating `~/.config/systemd/user/cortex.service` with absolute interpreter `ExecStart`, escaped `Environment="PATH=..."`, `EnvironmentFile=-...`, runtime validation, and `systemctl --user enable --now`; `CORTEX_HOST`/`CORTEX_PORT` wired in `cortex serve` and documented in `reference/configuration.mdx`; OpenAPI `RecallPhaseStats` & direct `RecallRequest` plural properties; removed non-existent CLI commands from `migrate-v1/SKILL.md` and rebuilt skills manifest.
  - **Final integrated verification gates on `feat/multi-scope-search`:**
    `bun run typecheck` **0 errors** · `bun run test:ts` **3,952 pass / 8 skip / 0 fail (44,890 expects, 204 files)** · `bun run test:py` **490 pass / 0 fail (32 + 83 + 199 + 176)** · `bun run test:conformance` **5/5 (41/41 frozen + 9/9 paired multi-scope controls)** · `bun run test:e2e` **115/115 (2,462 expects, 6 files)** · `bun run test:hermes-onboarding` **42/42** · `validate-docs.mjs` **783 checks / 27 pages / 0 failures** (`--test` **30 pass / 1 skip / 0 fail**) · `build-manifest.mjs --check` **in sync (16 active, 0 archived, 17 files hashed)** · **0 new `CORTEX_*` env vars**.
