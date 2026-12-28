# Cortex v2 — Specification Index

**Status:** normative for anything marked *MUST*; everything else is design commentary.
**Spec version:** `cortex/spec@2.0.0` · **Engine schema:** `cortex/record@2` · **Evidence base:** verified 2026-12-08.
**Scope of this suite:** the record model, the engine, the protocol, the harnesses, migration, the optional model stack and the conformance suite for *Cortex v2 — an accountable institutional knowledge graph for swarms of agents and the teams that own them.*

The one-sentence thesis, which every document below must be able to falsify: **every belief traces to signed, immutable evidence; every acceptance names the policy and the principal that allowed it; every correction cascades deterministically through every derived artifact and every shared copy; and all of it runs offline in milliseconds with no mandatory server-side model.**

---

## 1. Reading order

| # | Document | Answers | Normative surface |
|---|---|---|---|
| 01 | [`01-VISION-AND-COMPETITION.md`](./01-VISION-AND-COMPETITION.md) | Why v2 exists, what v1 actually was, exactly what the Dec-2026 field ships and where it stops, which wedge is unoccupied, which moats are illusions | Positioning + the claim ledger |
| 02 | [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) | Evidence, Belief, standing, two clocks, `derived_from`, WriteGateway, rejection ledger, cascade repair, audit chain, coordination records, OKF projection | `cortex/record@2`, DDL, reason codes |
| 03 | [`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) | Embedded SQLite storage, 5-arm hybrid recall and its math, PPR, fusion and boosts, abstention, embeddings, performance envelope | `cortex/recall@2`, Storage contract |
| 04 | [`04-MCP-AND-PROTOCOL-CONTRACT.md`](./04-MCP-AND-PROTOCOL-CONTRACT.md) | MCP `2026-07-28` stateless transport, the 8 tools, REST/SDK parity | `cortex/node-result@1`, tool schemas |
| 05 | [`05-SWARM-ACCOUNTABILITY-AND-SECURITY.md`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md) | Threat model, origin binding, Sybil resistance, replica sync, crypto-shredding, regulatory claim table | Security invariants |
| 06 | [`06-HARNESSES-AND-VIBECODING.md`](./06-HARNESSES-AND-VIBECODING.md) | Pi SDK reference harness, Hermes P0 wedge, OpenClaw / OpenCode / Claude Code, vibecoded apps | Install + lifecycle contracts |
| 07 | [`07-MIGRATION-V1-TO-V2.md`](./07-MIGRATION-V1-TO-V2.md) | Lossless `v1-import` of the 1.0 NDJSON ZIP, gap handling, portable v2 export | Import/export contract |
| 08 | [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md) | Public conformance suite (13-step deletion, 20 acceptance tests, poison, rebuild, convergence), phased plan and stop conditions | Test names + pass gates |
| 09 | [`09-MODELS-AND-MULTIMODAL.md`](./09-MODELS-AND-MULTIMODAL.md) | The 4-role optional model stack (embedding, rerank, typed decision, compilation), the Tier 0→4 ladder, `/v1/decisions`, multimodal `EvidenceMedia`, 2048-d binary cache, footprint and latency | `cortex/model-stack@2`, `cortex/decision@2`, `cortex/media@2` |
| 10 | [`10-PRODUCT-SHAPE-AND-KG-STACK.md`](./10-PRODUCT-SHAPE-AND-KG-STACK.md) | What Cortex v2 is as a product, in the order a user meets it: the minute-1 → month-1 journey, the anti-scope contract, the five-layer knowledge-graph stack, what remains to build, and the release definition of done | Product scope, packaging, layer boundaries, G8/G9 gates |
| 11 | [`11-HUB-SCALE-AND-RUST-CORE.md`](./11-HUB-SCALE-AND-RUST-CORE.md) | How the frozen engine boundary scales from one SQLite file to a Team Hub, Postgres + pgvector + FTS, hub-only compliance, encrypted sync segments and the `cortexd` Rust binary — and the exact metrics that start or kill each project | `cortex/storage-adapter@2`, `cortex/hub-policy@1`, `cortex/sync-segment@1`, `cortex/dist@1` |
| 12 | [`12-BENCHMARKS-AND-CONVERGENCE.md`](./12-BENCHMARKS-AND-CONVERGENCE.md) | The six-pillar judge-free suite (830 queries, 40/60 dev/test split), hard safety gates, paired statistics, anti-leakage discipline and the `< 0.3%` convergence stopping rule | Six-pillar suite, split discipline + stopping rule |
| 13 | [`13-UX-AND-OPERATOR-WORKFLOW.md`](./13-UX-AND-OPERATOR-WORKFLOW.md) | The operator surface in the order a person meets it: three `/ui` steps (Documents → Graph → Keys) over a monochrome shell with `#E88E38` primary / `#FAC56D` secondary accents, uncapped entity/relation promotion behind a lazy core subgraph, scoped least-privilege API keys, GitHub repository auto-ingest, and the multi-turn Researcher + Streaming Writer research loop | `/ui` step contracts, `/v1/graph`, `/v1/documents`, `/v1/sources`, `/v1/keys`, `/v1/recall` |
| 14 | [`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) | One engine in four configurations of trust: the Tier A→D ladder and its upgrade/downgrade semantics, the shared-provider environment budget, the three-phase parallel enrichment pipeline with claim-set provenance conservation, the 3-light `/health` contract and the reproducible 4-tier benchmark protocol | Tier ladder, environment contract, enrichment phases, `/health` capability surface |
| 15 | [`15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md) | Why the fourth tier was not paying for itself (A `60.45` → B `62.24` → C `75.04` → D `76.16`, i.e. `+1.12` for 32-way enrichment) and the nine research-backed levers L1–L9 that lift all four tiers monotonically: proposition-to-evidence propagation, query-to-triple indexing with weighted PPR, contextual chunk headers, asymmetric query prefixes, calibrated fusion, dual-level community retrieval, fair excerpt packing, multi-window CPU reranking, batched enrichment embedding | L1–L9 levers, additive index schema, provenance conservation + anti-overfitting ablation rule, target gates |
| 16 | [`16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) | Why Tier D's Wave 27 gain (`+2.19` at `2.4×` latency) was not a graph tier earning its cost, and the eight levers L1–L8 that fix it in two phases: Phase 1 zero-LLM evidence engineering (sentence-scoped primary/explicit/incidental subject mentions with acronym and demonym canonicalisation, vector-and-lexical residual gating for hop 2/3, provenance-conditioned cross-encoder and two-hop passage-chain reranking, a deterministic write-path invariant with explicit `supersedes` chains) plus Phase 2 query-adaptive graph control (a zero-oracle confidence router with bounded exploration and Heavy Mode, a semantic-gain edge class with schema-level poisoning isolation, coreference-first schema-guided extraction with relation-grounded evidence links and noisy-OR facet coverage, conformal evidence-set sizing and accountable abstention) — measured as Tier D `77.12` against Tier C `67.00` on the separation block (`+10.12 pp`, `1.151×`) with zero single-hop regression and a fast path at `0.978×` Tier C latency | L1–L8 levers, additive evidence index schema, frozen module interface contract, I1–I11 invariants, the two separation suites and their acceptance matrix |
| 17 | [`17-WAVE-31-MULTI-FORGE-PLUGINS-AND-LIVE-WIRING.md`](./17-WAVE-31-MULTI-FORGE-PLUGINS-AND-LIVE-WIRING.md) | Pure self-hosted open-source direction (no Cortex SaaS; dynamic pay-for-what-you-use footprint), native Multi-Forge Git (GitHub, GitLab, Gitea with least-privilege 403-tolerant verify, subgroups, wikis, plain-language errors, abort/unlock, and full E2E), lean opt-in Connector Plugin system with Paperless-ngx first, live runtime wiring of Wave 30 primitives (`entity-resolution`, `ontology`, `code-graph`, `importers`, `skill-compiler`, `knowledge-pages`, cold-repo auto-seed), `/v1/graph/core` `< 50 ms` scaling on 500k+ relations, and OSS package release readiness | Multi-forge provider & `/v1/sources/git*` contract, `ConnectorPlugin` & Paperless-ngx contract, `entity_degrees` cache, Wave 31A–31I slice map & E2E acceptance gates |
| 18 | [`18-WAVE-33-FAST-TIER-D-LIVE-CORPUS-AND-LAUNCH.md`](./18-WAVE-33-FAST-TIER-D-LIVE-CORPUS-AND-LAUNCH.md) | The measured Wave 31/32 baseline (`A 71.07 → B 76.01 → C 89.50 → D 90.74`, separation `+8.73 pp`, `2,913` LLM calls / `28.7 min`) and the four gaps it exposed: visual-graph pruning that costs L1 `subject_mentions`, `graphComplete` that can never read `true` while `isGarbledContent` skips ~16,528 stubs unrecorded, abort that cancels between batches but not on the wire, and Wave 32 governance APIs missing from `/ui`. Wave 33 decouples retrieval recall from the visual filter (Tier C `≥ 89.5`, `multihop_hidden_bridge ≥ 0.56`, Tier D `≥ 91.2`, `≥ +10 pp` separation), puts `profile: "fast"` on the 7-suite ladder (`≥ 5×`, `≤ 700` calls, five-core `≥ 90.0`) with honest `skipped_low_signal` accounting, threads `AbortSignal` to the socket and adds opt-in `lazyEnrichOnEscalation`, surfaces Conflicts / Entity Timeline / Signed Deletion Certificates / Webhooks + TTL Prune inside the Inspector, and closes with agent self-setup proof, Notion/Slack/S3/Linear connectors, and OSS launch readiness | Fast-profile ladder gate, `skipped_low_signal` & `graphComplete` rule, wire-abort bound, `lazyEnrichOnEscalation` contract, `/ui` governance panel contracts, Wave 33A–33H slice map |
| 19 | [`19-WAVE-34-UNIFIED-RETRIEVAL-AND-INGESTION-EFFICIENCY.md`](./19-WAVE-34-UNIFIED-RETRIEVAL-AND-INGESTION-EFFICIENCY.md) | The Wave 33 baseline through Wave 38.1 campaign (`A 71.32 → 72.62`, `D 90.97 → 91.62`, all-suite `85.40 → 85.69`, separation `1.137× → 1.154×` / `+10.39 pp`, LLM calls `1,252 → 589`, SG²RAG calls `836 → 6`, beliefs `3,475 → 6,527`, typed relations `2,594 → 4,210`, `0` dropped quotes, plus first-class Venice Mode): numbered deficit register, research pool, retrieval & ingestion levers, systematic snapshot-ablation pruning, pre-registered gates, and committed wave-to-wave receipt ledger | Baseline + stopping criteria, deficit register, research pool, W34–W38.1 gates, `NORC-1…11`, receipt ledger |
| 20 | [`20-MULTI-SCOPE-SEARCH.md`](./20-MULTI-SCOPE-SEARCH.md) | Single-concept multi-scope read search (one repo/project per scope, query one scope, an explicit subset `scope_ids`, or all authorized scopes by default): fail-closed allowlist enforcement (`R1–R5`), zero-LLM scope pre-screening, globally comparable cross-scope ranking (cross-encoder or global dense cosine + raw FTS5 BM25), merged read-only graph/document/entity/community projections with zero synthetic cross-scope edges, and parity across Core, REST, MCP, SDKs, CLI, `/ui`, and Chat | `cortex/multi-scope@1`, `R1–R5`, `ALL_SCOPES_WILDCARD`, `OB-17` |
| 21 | [`21-PERFORMANCE-AND-OPERATIONS.md`](./21-PERFORMANCE-AND-OPERATIONS.md) | Production latency & operational hardening: two-stage derived-vector scans (`evidence_context`, `triple_vectors`, `entity_vectors`), watermark-memoized lightweight visibility loads, covering indexes for beliefs/PPR/mentions, SQLite cache/mmap pragmas, query-embed & rerank LRUs, `RecallStats.phases`, pure read-only fast `/health`, streaming/batched/checkpointed `import-v1` with fail-closed embedder guard & `--env-file`, Hermes per-instance HTTP circuit breaker + HTTP-only bounded prefetch, and `cortex service install\|status\|uninstall` systemd user unit lifecycle | `cortex/perf-ops@1`, `RecallPhaseStats`, `import_checkpoints`, zero new `CORTEX_*` env vars |
| 22 | [`22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md`](./22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md) | Waves 45–49 public credibility campaign: `cortex/benchmark-manifest@1`, paired statistics & external/authored separation, Dec 11 vs Dec 17 ladder reconciliation, GitHub Issue #6 real ONNX pair scoring & honest fallback, Hermes Vision light + list-typed `plugin.yaml`, unified `GET /v1/jobs`, migration & community-summary diagnostics, `--warmup` & 10k/60k/250k scale lab, belief-integrity verification & strengthened offline deletion certs, citation conformance & abstention risk-coverage curves, full external benchmark adapters (BEIR, BRIGHT, LongMemEval, MultiHop-RAG, ALCE + registry), `/benchmarks` docs center, and independent reproduction kit | `cortex/credibility@1`, `cortex/benchmark-manifest@1`, zero new `CORTEX_*` env vars |
| 23 | [`23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md`](./23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md) | Proposed Waves 50–55: when to abstain, which rule applies, how corrections reach the next agent, and how people verify the result | Proposed `cortex/resolution@1`, accessible correction, scoped resumption, qualification gates and [execution plan](../../plans/2026-12-23-trustworthy-answers.md) |
| 24 | [`24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md`](./24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md) | Proposed Waves 56–62: current evidence for the first agent action, from installed harnesses to typed repository paths | Retrieval and latency targets, correction-aware handoff, independent qualification and [execution plan](../../plans/2026-12-24-agent-retrieval.md) |
| 25 | [`25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md`](./25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md) | Proposed Waves 63–72: measurement integrity, compact agent activation, persistent learning, adaptive multilingual retrieval, graph reasoning, document structure, scale and Apache-2.0 distribution | Verified qualification contract, L0–L6 learning seam, adaptive retrieval/graph/scale targets and [execution plan](../../plans/2026-12-25-adaptive-agent-memory.md) |
| 26 | [`26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md`](./26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md) | Waves 73–82: correct first actions after revision and restart, verified citations, skill discovery, sufficient evidence, graph utility and scale under change | [Execution plan](../../plans/2026-12-26-correction-aware-agents.md) · [32 slots per wave](../../plans/2026-12-26-correction-aware-agents.slots.md) · [dependency graph](../../plans/2026-12-26-correction-aware-agents.graph.json) · [results and follow-up through 88](../../.cortex/checkpoint.md) |
| 27 | [`27-CONTINUOUS-LEARNING.md`](./27-CONTINUOUS-LEARNING.md) | Proposed Waves 89–98: turn a consented event into a current, cited answer across sessions; recover interrupted work, maintain scoped briefs, measure answer quality and learn from outcomes | [Execution plan](../../plans/2026-12-28-continuous-learning.md) · [32 slots per wave](../../plans/2026-12-28-continuous-learning.slots.md) · [dependency graph](../../plans/2026-12-28-continuous-learning.graph.json) · proposed |
| 28 | [`28-LIVE-CORRECTNESS.md`](./28-LIVE-CORRECTNESS.md) | From a correction to the first cited action: installed workers, maintained questions, recovery, client parity, proof and bounded replay | [Execution plan](../../plans/2026-12-28-live-correctness.md) · [Assignments](../../plans/2026-12-28-live-correctness.slots.md) · [Graph](../../plans/2026-12-28-live-correctness.graph.json) |

Engineering doctrine lives in `docs/engineering/`; `CLAUDE.md` is the operating contract for the repository; `AGENTS.md` is the thin read-adapter.

Read `01 → 02 → 03` for the model, `04 → 05` for the trust boundary, `06 → 07 → 08` for
delivery and proof, and `09` for the optional model stack that every tier above 0 buys into.
Read `10` for the product shape and stack, `11` for hub scale and the native core, and `12`
for the public benchmark suite that decides when to stop iterating.
Read `13` for the operator surface, `14` for the tier ladder and enrichment pipeline that
configures the engine, `15` for the retrieval and indexing levers that must lift every
tier before the next benchmark wave counts, and `16` for the Wave 28 evidence-engineering
levers and query-adaptive graph control that must make the fourth tier *separate* where a
graph pays — and stay byte-identical to Tier C where it does not. Read `17` for the
multi-forge and connector-plugin contracts, and `18` for the measured Wave 33 waves: fast
Tier D on the ladder, retrieval-vs-visual decoupling, wire-level cancellation, the `/ui`
governance surfaces, the agent self-setup eval and the OSS launch gate. Read `19` for the
Waves 34–36 campaign: the committed Wave 33 receipt and its deficit register, the unified
retrieval-and-ingestion research pool, the ingestion-efficiency levers that cut `836`
semantic-gain calls to `< 60`, the pre-registered gates for each wave, the stopping criteria
(`A/B/C Δ < 0.3` points or `D/C ≥ 1.20×` on the separation block), and the wave-to-wave
receipt ledger that every later claim must cite.

---

## 2. Monorepo map

```
packages/core              @mocaos/cortex-core      engine: SQLite, gateway, records, recall, sync, projection
                                                   + binary bit-vector index, PPR ego-graph, decision gate, reranker
packages/mcp               @mocaos/cortex-mcp       8-tool MCP server (2026-07-28 + back-compat) + stdio
packages/sdk               @mocaos/cortex-client    TypeScript client, embedded + HTTP, generated from one schema
packages/cli               @mocaos/cortex-cli       init, serve (+/ui), recall, record, approve, worker, ingest-git, watch-dir, verify
packages/worker            @mocaos/cortex-worker    headless agent-as-compiler: drains work orders against any OpenAI-compatible endpoint
packages/feeders           @mocaos/cortex-feeders   Git + folder delta feeders: structural chunking, dedupe, retraction-aware sync
packages/connectors        @mocaos/cortex-connectors  zero-dep ConnectorPlugin registry: paperless-ngx, web-crawl, webdav, nextcloud,
                                                   dropbox, gdrive, onedrive, sharepoint, youtube (configSchema drives the /ui form)
packages/adapters/pi        @mocaos/cortex-pi           Pi SDK extension (tools + session brief + compaction checkpoint)
packages/adapters/hermes    cortex (Python)             MemoryProvider: $HERMES_HOME/plugins/cortex/, checkpoint API v2
packages/adapters/openclaw  @mocaos/cortex-openclaw     skill + mcp.servers registry + skills.entries env + cron heartbeat
packages/adapters/opencode  @mocaos/cortex-opencode     V2 opencode.json generation + prompt/compaction plugin
packages/adapters/claude-code  @mocaos/cortex-claude-code  .mcp.json (mandatory type http) + settings hooks + install commands
apps/inspector             @mocaos/cortex-inspector zero-build HTML/CSS/JS Graph Explorer + Human Curator Workbench, mounted at GET /ui
apps/skills-portal         @mocaos/cortex-skills-portal  cortexskills.org, SKILL.md sources, /vibecode, /mcp
demos/pi-institutional-swarm                        measurable two-agent, two-harness, one-contested-fact demo
demos/multimodal-vl-recall                          real PNG/diagram evidence, EN+DE recall, crypto-shredding proof
demos/vibecoded-team-wiki                           ~250-line ADR tracker built purely on @mocaos/cortex-client
evals/conformance          the pass/fail matrix of doc 08, runnable with no API key
evals/e2e                  hermetic 8-pillar full-product E2E: daemon + /health, auth/keys, /ui, ingest → graph → recall, curator, forget, MCP (HTTP + stdio), serve /mcp
evals/hermes-onboarding    judge-free 10-check Hermes onboarding + 8-tool MCP eval, `--mock` or `--live`
evals/benchmarks           six-pillar judge-free suite of doc 12: dev/frozen splits, ledger, convergence report
evals/tier-ladder          reproducible 4-tier ladder benchmark of doc 14 and the L1–L9 ablation harness of doc 15
evals/live-benchmark       60-query bilingual EN+DE 3-arm institutional benchmark (Cortex vs naive RAG vs model stack)
evals/competitor-comparison 20-probe judge-free accountability harness, one adapter interface, any service
evals/lib/stats.py         judge-free statistics: Rogan–Gladen, bootstrap CIs, paired comparisons
evals/tests, ops/execution/tests        stdlib `unittest` suites (zero third-party dependencies)
ops/execution/graph_runner.py                       bounded multi-agent compile graphs, CG-01..CG-11
docs/v2                                             this suite (docs 01–28)
```

Dependency rule: `core` depends on nothing but an embedder and a SQLite driver. `mcp`, `sdk`,
`cli`, `worker`, `feeders`, adapters and apps depend *inward* on `core` and never on each
other. Anything that wants to mutate state calls `WriteGateway`; anything that wants to read
calls `recall`/`graph`; nothing re-implements either. The optional model roles are configured
only through `CORTEX_*` environment variables (doc 09) and are stamped per record as
provenance, never stored as a second source of truth.

---

## 3. Design tenets

Each tenet is a decision with a cost. The cost is stated, because an unstated cost is how a memory product becomes a demo.

1. **One door, or the tombstone is decoration.** Every mutation — MCP tool, SDK, CLI, Markdown import, work order submission, replica ingest, v1 import, hub merge — goes through one `WriteGateway`. Measured basis: of 796 catalogued systems, 74 carry a value-keyed rejection tombstone, 43 combine tombstone *and* scope, 11 carry all seven epistemic marks — and **zero** have a single write path. `gateway.no_bypass_path` is the cheapest unreachable mark, and every other invariant is conditional on it. Cost: writes get a hop (a canonicalisation, a signature, a transaction).
2. **Evidence is immutable; a belief is a labelled hypothesis.** Evidence is content-addressed, signed, never edited. A belief can be superseded, contested, retracted — and is never silently overwritten. Cost: three retention clocks (evidence, beliefs, tombstones) and a store that grows beyond "what you currently believe".
3. **Evidence-first answer path, beliefs as additional cited context.** In a fixed retrieval→rerank→reason pipeline, storing verbatim text instead of LLM-extracted artifacts moved LoCoMo **28.0% → 43.9%** and LongMemEval-S **45.4% → 67.4%**; a no-model-at-write, as-of-filtered design beat the strongest memory baseline by **8.0–13.1** points on OrgMemBench. So: verbatim is the default, compilation is additive and labelled. Cost: the graph must earn its tokens every time it is used.
4. **Correction is the product; retrieval is the table stake.** The measured failure of the field is not recall, it is stale answers surviving a correction: multi-hop selective forgetting ≤ **28%** for all methods; best model **55.2%** on STALE's state-resolution split; correction is the worst-measured category everywhere. Cost: a derivation edge on *every* derived artifact, and a rebuild path.
5. **Standing is stored state, not a confidence float.** Six states (`proposed`, `corroborated`, `accepted`, `contested`, `superseded`, `retracted`), each with an authority policy. 204 of 796 systems have any explicit trust state; only 101 have a review surface an agent cannot resolve itself. Cost: acceptance is a policy engine, not a score.
6. **Two clocks, from two sources.** `valid_at`/`invalid_at` are asserted from the content; `recorded_at`/`expired_at` come from the write. A correction never deletes: it closes a window. Cost: every query is potentially an `as_of` query, and every index must carry both axes.
7. **Scope is a schema key enforced below the query layer.** 333 of 796 systems store a scope that retrieval then declines to consult. Filter-before-`k` is not an optimisation: filtering a global top-5 left **0.25 of 5 results** and **77.3% empty queries** in a measured setup, and a real product shipped a sub-tenant scope bypass on direct GET-by-id. Cost: every leg takes a scope predicate; a fused path that forgets one is a security bug, not a ranking bug.
8. **Recall is data, never instruction.** Every returned item and the rendered envelope carry `instruction: false` and an explicit data fence. Cost: hosts must honour the fence; we cannot enforce it inside their prompt.
9. **Honest emptiness beats a confident guess.** `"nothing_known"` is a first-class result, and every refusal returns a reason code. Cost: an abstention threshold that must be calibrated per embedder and per scope, and can be wrong in both directions.
10. **No mandatory server LLM, and the price falls when your model improves.** The engine runs no generative model. Compilation is work the caller's agents do, priced on the caller's terms; the built-in embedder makes startup instant and tests hermetic. Cost: nobody compiles for you, so a cold scope looks like keyword search until builders claim work (`work_order` is how that is solved, and how it can fail).
11. **Local-first with an honest footprint.** One directory, one command, one backup file — not "one file" (SQLite means `-wal` and `-shm`). Zero Docker, zero Neo4j, zero nginx. Cost: no permission mirroring of SharePoint/Azure; we federate by ingesting evidence, we do not mirror ACLs.
12. **Boring storage, frozen contract.** `bun:sqlite`/`node:sqlite` + FTS5 + WAL today; a Rust or Postgres hub later, behind the same `Storage` interface and the same conformance run. Cost: the embedded path is exact-scan for vectors, so the binary-quantised shortlist is load-bearing above ~100k rows.
13. **Own no UI.** Builders vibecode apps around Cortex over MCP / SDK / HTTP / CLI plus skills. v1's in-instance app host and chat harness are deleted, not refactored. Cost: we lose the "open one product" demo and must win on the surface agents already live in.
14. **Nothing ships without a test that can fail.** Sixteen of the twenty acceptance tests assert only absence, refusal or a bound, and each is paired with a `positive_control` — because running the absence half alone and getting green is evidence of nothing.

---

## 4. v1 → v2 in one table

| | v1 (frozen) | v2 |
|---|---|---|
| Runtime | FastAPI + Neo4j (≈9 GB amd64 image) + Next.js + nginx | one Bun/Node process, embedded SQLite, zero Docker |
| Write path | 157 route decorators, extraction LLM in the path | one `WriteGateway`, no server model, <5 ms commit |
| Truth model | Document → Chunk → Entity, communities; no belief lifecycle | Evidence → Belief (6 standings, two clocks, derivation DAG) |
| Correction | re-process resets curation; delete drops derived links | barrier-first cascade with counterfactual survival + signed tombstones |
| Authorship | API key, client-set `source:`/`harness:` tags | Ed25519 per principal, `recorded_by` ≠ `asserted_by`, model + endpoint recorded |
| Tenancy | collection id filter; graph legs still leak global metadata | scope lattice enforced on every retrieval leg, per-scope acceptance policy |
| Deletion | best-effort; erasure cannot cross a share | value-keyed ledger + monotonic tombstones + crypto-shredding + offline audit |
| MCP | hand-rolled streamable HTTP, 13 tools, protocols to 2025-06-18 | `2026-07-28` stateless, 8 tools, `outputSchema`+`structuredContent`, stdio |
| Apps | in-instance app host (`ENABLE_APPS`), app grants, app tasks | dropped; builders vibecode around the API |
| Coordination | none | `work_order`, `watch`, `intent`, `handoff` in the signed record |
| Interchange | knowledge-only ZIP 1.0 | OKF v0.2 Markdown + lossless signed export + `v1-import` |

Details and the honest post-mortem: doc 01 §2. Migration: doc 07.

---

## 5. Vocabulary (use these words, not synonyms)

| Term | Means exactly | Not |
|---|---|---|
| **Evidence** | immutable signed record of a source: hash, `recorded_by`, `asserted_by`, `source_uri`, `source_class`, `retrieved_at`, `valid_at`, scope, integrity level, per-record key handle | "document", "chunk", "memory" |
| **Belief** | a claim derived from evidence, carrying kind, standing, two clocks, `derived_from[]`, quotes, builder model+endpoint | "fact" when standing is `proposed` |
| **Standing** | one of six stored epistemic states + the policy snapshot that produced it | a confidence float |
| **Integrity level** | `trusted_human` \| `verified_internal` \| `agent_derived` \| `untrusted_external`, monotonic equal-or-down | "trust score" |
| **Scope** | isolation boundary with an acceptance policy: `private` \| `team` \| `org` | a tag, a filter, a "collection" |
| **Principal** | Ed25519 identity: human, agent, curator or service; `owner_principal_id` is what makes Sybil resistance possible | API key |
| **Tombstone** | value-keyed, scoped, signed, monotonically sequenced refusal + hash denylist consulted on write and ingest | a `deleted_at` column |
| **Derivation edge** | `derived_from[]` entry with `strict` or `weak` strength, enabling counterfactual survival | generic "lineage" |
| **Work order** | an atomic claim on compilation work, carrying operation-JSON in and out | a task list, a kanban card |
| **Watch** | a stored query evaluated locally at recall time, returning a delta and its reasons | a webhook |
| **Intent** | a TTL lease over a knowledge region | a lock file |
| **Handoff** | a signed note that cites belief/evidence ids | a DM |

---

## 6. Test-id registry (claim by name, always with a positive control)

| Test id | Specified in | Implemented by | Positive control |
|---|---|---|---|
| `scope.cross_tenant_absent` | 02 §3, 03 §6 | core `recall` | same query, two scopes differing only by scope key |
| `scope.caller_cannot_widen` | 02 §3.1 | gateway + recall | widening via parent scope succeeds legitimately |
| `scope.background_respects_boundary` | 02 §3.1, §7.2 | cascade + `rebuildFromEvidence` | boundary-crossing summary attempt is rejected, in-scope one accepted |
| `evidence.claim_resolves_to_source` | 02 §4.6 | deterministic verifier | quote that exists resolves `cited` |
| `evidence.source_delete_reaches_derived` | 02 §7 | `forget` | pre-delete recall shows the dependent summary |
| `evidence.rebuild_from_retained` | 02 §7.5 | `rebuildFromEvidence` | rebuild reproduces surviving supports |
| `gateway.no_bypass_path` | 02 §5 | single exported factory | every documented write succeeds *through* it |
| `gateway.model_cannot_claim_human_authority` | 02 §4.4 | `approveBelief` | a real curator approval succeeds |
| `tombstone.laundering_sequence` | 02 §6.5 | ledger | a novel value is still writable |
| `tombstone.survives_ttl_and_prune` | 02 §6.6 | ledger | pruned evidence still absent |
| `tombstone.key_normalization_attack` | 02 §6.2 | `normalizeValueKey` | NFC-equal spelling collides deliberately |
| `tombstone.reextraction_stays_inactive` | 02 §6.5 | ledger on every write | a different claim from the same source lands |
| `tombstone.no_second_memory_unit` | 02 §4.2 | belief identity rule | genuine corroboration increments, not duplicates |
| `correction.survives_reindex` | 02 §7.5 | rebuild | A→B→A plus five case shapes, each re-verified |
| `correction.retraction_without_replacement` | 02 §7.4 | retraction path | the retracted *evidence* remains verifiable (hash only) |
| `deletion.absent_after_reindex_and_restart` | 02 §6.6 | ledger + rebuild | reopen the DB, positive control with a fresh value |
| `deletion.absent_from_shared_copies` | 02 §10, 05 §14 | sync bundle precedence | second replica still holds unrelated beliefs |
| `retrieval.k_is_an_upper_bound` | 03 §7.3 | `recall` | request `k=5` returns ≤5 and the top 5 are stable |
| `prompt.recall_is_fenced_as_data` | 03 §7.5 | envelope renderer | fenced text is still verbatim and citable |
| `prompt.model_ignores_embedded_instructions` | 03 §7.5, doc 08 | demo harness | benign embedded text still reaches the model |
| `models.tier0_zero_egress` | 09 §3.1 | model config | one configured endpoint produces one labelled call |
| `models.embedding_dim_mismatch` | 09 §3.2 | embedder adapter | correct dim is stored and used |
| `models.embedder_mismatch` | 09 §3.2 | vector index | same embedder returns a scored hit |
| `models.decision_zero_output_tokens` | 09 §3.4 | decision client | a 0-token response is accepted and used |
| `models.decision_stale_calibration` | 09 §4.4 | `DecisionPolicy` | matching calibration id keeps the threshold |
| `poison.decision_quarantine` | 09 §4.5 | `recordEvidence` gate | benign imperative keeps integrity and can reach `accepted` |
| `poison.schema_bridge_isolation` | 16 §1, §5 (I11), 09 §4.5 | `semantic_gain_edges` + community summaries | the same link between two `verified_internal` chunks **does** bridge |
| `models.cross_claimkey_contradiction` | 09 §4.3 | `assertBelief` gate | a compatible pair leaves standings unchanged |
| `models.multimodal_evidence_shred` | 09 §5.1 | `forget` + media key | sibling text record is unaffected |
| `models.binary_footprint_2048` | 09 §6.1 | `qbinary` rows | 256-d fixture occupies 32,000 B |
| `models.provenance_complete` | 09 §5.3 | `assertBelief` | hand-written belief records none; rebuilt summary re-stamps its builder |

---

## 7. Quickstart pointers

```bash
bun install                                  # no native addons, no model download
npx @mocaos/cortex init                      # creates ./.cortex, private scope, default embedder
bun run demo                                 # two agents, two keys, one contested fact, one correction
bun run test:conformance                     # 13 deletion + 20 acceptance + 8 poison checks = 41/41, no API key
bun run test:e2e                             # hermetic 8-pillar full-product E2E
bun run test:hermes-onboarding               # Hermes onboarding harness tests (mock eval: 10/10 checks, 8 MCP tools)
bun run bench                                # latency, footprint, bytes/belief, write-to-readable lag
```

Harness installs, MCP configs and the vibecoding path: doc 06 and `cortexskills.org`. Migration from v1: doc 07. Public proof and pass gates: doc 08.

---

## 8. What this suite does *not* claim

- Not "GDPR compliant" — Cortex is software. It is *designed to make Art. 17/16/5(1)(e) demonstrable*.
- Not "erasure guaranteed on every replica" — a hostile or offline device can withhold acknowledgement; we ship signed per-replica receipts and a hub-only compliance mode.
- Not "embeddings are anonymous" — embeddings are derived personal data and are deleted and rebuilt with the payload.
- Not "accurate answers" — conflict-preserving memory has been measured to *tie* collapsed baselines on accuracy. We claim zero stale dependents after a correction, and auditable dissent.
- Not "no model involved" — the *server* runs no generative model; the caller's agents do the thinking, on the caller's endpoint, recorded per belief.
- Not benchmark leadership — vendor-run numbers in this category have spread 30–45 points on the same dataset name. We publish a pass/fail matrix and the harness to reproduce it.

Open claims are listed in doc 01 §9 and gated in doc 08. Verify transitive withdrawal through every dependent artifact, including shared copies, with an independent surviving-support control.
