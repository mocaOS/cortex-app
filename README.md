<div align="center">

# Cortex v2

**Accountable Institutional Knowledge Graph for Agent Swarms**

Memory an organization can check: every belief traces to signed evidence, every acceptance names who allowed it, and every correction cascades deterministically through every derived artifact — running in milliseconds on your own machines over MCP.

![TypeScript](https://img.shields.io/badge/TypeScript-Bun%20%2F%20Node%2022%2B-3178C6)
![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB)
![Storage](https://img.shields.io/badge/Storage-embedded%20SQLite%20%2B%20FTS5-003B57)
![Conformance](https://img.shields.io/badge/conformance-41%2F41-brightgreen)
![License](https://img.shields.io/badge/License-Apache--2.0-D22128)

[Specification](docs/v2/00-INDEX.md) · [Quickstart](#60-second-quickstart) · [Benchmarks](#measured-not-claimed) · [Monorepo map](#monorepo-map) · [How it compares](#how-cortex-v2-compares-honestly) · [Skills](https://cortexskills.org)

</div>

---

## The one-sentence version

Most memory layers store **what an agent said**. Cortex v2 stores **what an organization is willing to stand behind** — an immutable, signed evidence record underneath every belief, an explicit standing for that belief, a named human behind every org-level acceptance, and a deletion path that provably reaches every summary, vector, edge, replica and cached projection derived from it.

That is the whole product. Everything below is machinery in service of that sentence.

It is also **100% open source and self-hosted**: one Bun (or Node 22+) process and one SQLite
file you own, no hosted control plane, no telemetry, and a footprint that grows only when you
opt into a model tier or a connector plugin.

## Why v2 exists

Cortex v1 was a correct idea with too much attached to it. The graph was real, the provenance was real, but the deployment was a mandatory multi-service stack — a 9 GB Neo4j image, Next.js, nginx, a chat harness, an in-instance apps host, and a server-side extraction bill that grew with every document. Builders had to adopt our app platform to get our memory.

Cortex v2 drops the platform and keeps the accountability. The engine is a single embedded SQLite file with FTS5 and quantized vectors. There is no Docker requirement, no mandatory server LLM call, no chat UI, and no app host. Agents reach it over MCP; humans reach it over the same eight tools, the TypeScript SDK, HTTP, or the CLI; and builders vibecode their own apps around it instead of inside it.

### v1 → v2, precisely

| | Cortex v1 | Cortex v2 |
|---|---|---|
| **Runtime** | Mandatory Neo4j + Next.js + nginx stack | One embedded SQLite file (`bun:sqlite` / `node:sqlite`), WAL + FTS5, zero Docker |
| **Footprint** | ~9 GB graph service, multi-container | Single-digit MB per 10k beliefs, sub-ms FTS5 lookups |
| **Distribution** | A hosted Cortex Cloud control plane alongside the OSS engine | 100% open source, self-hosted: no hosted control plane, no billing tiers, no telemetry |
| **Write path** | Server-side LLM extraction implied on every ingest | Deterministic verifier; agents assert, humans approve. No mandatory LLM bill |
| **Apps** | In-instance apps platform (`ENABLE_APPS`) | Your app, your repo: MCP / SDK / HTTP / CLI + skills |
| **Chat** | `cortex-chat` as a harness with server-side researcher/writer agents | None. Your harness keeps its own UI |
| **Provenance** | Chunk citations | Ed25519-signed immutable `Evidence` + `derived_from[]` DAG, quote-exact citation checks |
| **Truth model** | Implicit "latest wins" | Six-state `standing` (`proposed → corroborated → accepted`, plus `contested`, `superseded`, `retracted`) |
| **Acceptance** | Whoever wrote last | `private` / `team` / `org` policies, distinct-principal Sybil resistance, off-agent human approval bound to a payload hash |
| **Deletion** | Best-effort cascade | Barrier-first MemoRepair cascade + value-keyed tombstones + AES-256-GCM crypto-shredding + signed audit chain |
| **Sync** | Instance-bound exports | Replica sync with monotonic signed tombstones, so deletion follows every copy |
| **Cortex skills** | Separate repository | Absorbed: `apps/skills-portal/`, served at `cortexskills.org` |
| **Search** | Dense vectors + graph traversal | Five-arm hybrid: BM25 + quantized vectors + HippoRAG-2 PPR + temporal + scope, fused by RRF, with honest abstention |

The through-line: v1 asked you to run our product. v2 asks you to own your memory.

## Self-hosted by default, footprint by opt-in

Cortex v2 is pure open-source, self-hosted infrastructure: no hosted control plane, no
multi-tenant billing layer, no usage metering, no telemetry. The baseline install is one Bun
(or Node 22+) process and one embedded SQLite file — Tier A, zero API keys, zero external
services, zero added required dependencies.

Footprint then grows only when an operator asks it to:

- **Model tiers are environment edits.** Tier B (GPU rerank) → Tier C (neural/multimodal
  embeddings) → Tier D (parallel LLM graph/belief/community enrichment) each change what the
  process talks to, never the schema. No re-index, and leaving a tier off costs nothing.
- **Connector plugins are opt-in by construction.** Native git forges and connectors live in
  their own workspace packages; an unused connector is not imported, so it costs **0 bytes of
  RAM and 0 startup ms**. Disabling one leaves the core engine, its schema and every signed
  evidence record intact.
- **Every connector writes through one door.** Forge syncs and connector plugins call
  `WriteGateway` only (`recordEvidence` / `recordEvidenceBatch` / `forgetBySourcePrefix`),
  carrying deterministic content hashes, Ed25519 provenance, scope isolation and value-keyed
  deletion cascades.

## The full showcase surface

Everything below is in this tree and runnable today — no paid tier, no hosted service, no
API key required for the default path.

| Surface | What it does | Where |
|---|---|---|
| **Embedded engine** | One SQLite file (WAL + FTS5), five recall arms, signed evidence, six standings, tombstones, audit chain | `packages/core` |
| **In-memory bit-vector + PPR** | Sign-bit vectors scanned by XOR+popcount, then exact rescore; bounded 2-hop PPR ego-graph (≤ 180 nodes / ≤ 480 edges) — **recall p95 well under 30 ms at 10k rows** on laptop-class CPUs | `packages/core/src/{vector-index,engine}.ts` |
| **`/ui` Graph Explorer & Curator Workbench** | Zero-build, self-contained HTML with a **graph-first full-screen canvas** — a flex-locked viewport that cannot scroll-grow (no `ResizeObserver` feedback loop), a floating HUD, a slide-over entity inspector, and an empty-graph CTA that links straight to Documents. A compact topbar carries the stats (`Documents · Entities · Relations`) plus a `More ▾` popover, and the **3-Light Stack Indicator** (`Rerank (CPU/GPU)` · `Embeddings` · `LLM Graph`) reads `/health` capabilities. Every document shows a **Tier D coverage badge** (`TIER D` / `PARTIAL` / `EMBEDDED` / `BASIC`) with one-click gap-closing enrichment through `POST /v1/enrich` (optional `sourceUri` / `sourceUris` targeting), and the pending + contested approval queue and offline Ed25519 audit badge sit behind the Advanced drawer — mounted at `GET /ui` before agent auth | `apps/inspector` |
| **Modular 4-tier ladder (Tiers A → D)** | One engine, four configurations set by environment only: **Tier A** Basic (built-in CPU reranker, zero keys) → **Tier B** GPU rerank over `/v1/rerank` → **Tier C** neural/multimodal embeddings plus `POST /v1/reembed` backfill → **Tier D** parallel 3-phase LLM graph/belief/community enrichment via `POST /v1/enrich` and `CORTEX_INGEST_CONCURRENCY=2..64`; upgrade is an env edit, no re-index, and the shared pair `CORTEX_LLM_BASE_URL` + `CORTEX_LLM_API_KEY` is inherited by every role | `docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md` |
| **Multi-forge Git + folder delta feeders** | Native **GitHub, GitLab and Gitea** connections — cloud or self-hosted LAN forges over `http://` or `https://` — with per-vendor clone auth, least-privilege PATs where a `GET /user` **403 counts as authenticated** (no `read_user` / *User: Read* required), full GitLab nested-subgroup namespaces (URL-encoded project ids), optional wiki ingestion (GitHub `.wiki.git`, GitLab/Gitea wiki APIs), credential `verify()` + repo `browse`, plain-language error diagnosis with expandable raw detail, abort/unlock on a stuck sync, and capped exponential backoff on scheduled failures. PATs are AES-256-GCM encrypted at rest and never returned (only `hasToken` / `tokenLast4`). Structural chunking, content-hash dedupe, rename/delete retraction via `forgetBySourcePrefix`, signed evidence per change, and Code-as-Graph for tracked `.ts/.js/.py/.go/.rs` files; `--work-orders` queues compilation instead of writing beliefs | `packages/feeders` (`git-providers/`), `cortex ingest-git`, `cortex watch-dir` |
| **Lean connector plugins** | `@mocaos/cortex-connectors`: one dependency-free `ConnectorPlugin` contract whose `configSchema` drives a generic `/ui` form, one shared `connector_sources` table with AES-256-GCM secrets — **zero new SQLite tables or UI boilerplate per connector** — and **nine built-in connectors**: **Paperless-ngx** (incremental `modified__gt` sync, tag/correspondent/document-type filters, `validAt` from the Paperless date, full-ID reconciliation that retracts deleted *or untagged* documents), **Web Import & Crawler** (seeds + sitemap, depth/page budget, include/exclude prefixes, ETag re-crawl), **WebDAV** (Synology, QNAP, ownCloud, Koofr, Hetzner, Seafile, MagentaCLOUD, rclone, dufs), **Nextcloud**, **Dropbox**, **Google Drive** (Service Account, zero OAuth consent), **OneDrive**, **SharePoint** and **YouTube Transcriber**. Every connector reconciles on an opaque cursor, keeps source dates as bi-temporal `validAt`, retracts upstream deletions through value-keyed tombstones, and backs off on failure; unused plugins are not imported, so they cost nothing | `packages/connectors`, `GET /v1/connectors`, `/v1/sources/connectors*` |
| **Vibecoded ADR tracker** | A working team decision log in ~250 lines of application code, built purely on `@mocaos/cortex-client` — no database, auth layer or search engine of its own | `demos/vibecoded-team-wiki` |
| **`demos/cortex-chat` frontend boilerplate** | One Bun process, no build step, no database: streaming SSE answers with **clickable inline citations** (`[1]`, `[1, 3]`, `[src_1]`), bottom source pills, and a **full-source highlighted auto-scrolling popup** that opens the verbatim document at the cited span — v1 reading UX on v2 provenance, with the `why()` lineage, contested claims side by side, and a 1-click `forget()` that crypto-shreds the record and shows the erasure receipt. Fork it and rename it | `demos/cortex-chat` (`bun run demo:chat`) |
| **`bun run showcase`** | Seeds a coherent institutional swarm (bilingual runbooks, a contested claim, watches, intents, handoffs), starts the daemon and prints the `/ui` URL + curator token | `packages/cli/src/bin.ts` → `GET /ui` |
| **Durable Profile facade + Vercel AI SDK tools** | `openCortexProfile(name)` / `client.profile(name)` hand back a durable 5-verb memory surface (`remember`, `ingest`, `recall`, `forget`, `list`) over a real `~/.cortex/profiles/<name>.db`, auto-creating the deterministic `scope:profile:<name>`. It is a translation layer, never a second write path: evidence still goes through `record()`, beliefs through `assert()`, deletion through `forget()`, and reserved provenance keys are stripped so a caller cannot forge a principal. `createCortexTools()` returns plain `{ description, inputSchema, parameters, execute }` objects the Vercel AI SDK, OpenAI function calling and Anthropic tool blocks all consume, and `buildCortexContextBlock()` wraps recall in a fence-safe data block | `packages/sdk` (`facade.ts`, `ai-sdk.ts`) |
| **Zero-dep Python SDK** | `mocaos-cortex`: a stdlib-only `CortexClient` over the daemon's `/v1/*` surface, the same 5-verb `CortexProfile`, drop-in OpenAI Agents tools, a LangGraph `CortexBaseStore` (`put` / `get` / `search` / `delete`, latest-wins per key, tombstones on retract), and zero-bloat bridges for **LiteLLM callbacks, CrewAI memory and Pydantic AI toolsets** — no framework import required in any of them. `pip install mocaos-cortex`, zero runtime dependencies, API key never repr'd or logged and dropped on cross-origin redirect | `packages/sdk-python` |
| **Universal harness installer** | `cortex install <claude-code\|opencode\|openclaw\|pi\|hermes\|all>` — one idempotent code path that deep-merges Cortex entries beside unrelated config, keeps a `0600` `<file>.cortex.bak` backup before any rewrite, reports `unchanged` on a second run, and `uninstall` removes only Cortex-owned keys. `--dry-run` prints the planned writes and diffs and touches nothing; `detectGitRepoLayout` resolves the repo root with no subprocess, so it is worktree-safe | `packages/cli/src/installer.ts`, `packages/feeders/src/git-layout.ts` |
| **Offline presets, importers, pages & ontology** | MIT 8-language offline ONNX presets (`hs-embed-1`, `hs-rerank-1`) and `/v1/systemone` (`hs-decide-1-flash`) added with **zero new `CORTEX_*` env vars**; lossless COGX 0.2 and Mem0 importers (checksum and major-version refusal, deletes become value-keyed tombstones); a traceable `SKILL.md` compiler with freshness checking; Living Knowledge Pages with a section-level derivation DAG and Sybil-resistant `proofCount`; per-scope `ScopeOntology` (`edgeTypeMap`) enforced at write time; zero-LLM Code-as-Graph over TypeScript, JavaScript, Python, Go and Rust; deterministic 3-way entity blocking plus entropy-gated MinHash/LSH; and pure-UTC write-side temporal resolution | `packages/core`, `packages/parsers`, `packages/feeders` |
| **Live wiring: pages, skills, importers, big-graph speed** | Every primitive above is reachable from the running system: `GET`/`POST /v1/pages`, `GET`/`PATCH /v1/pages/:slug` and `/freshness` plus SDK methods for Living Knowledge Pages; `cortex compile-skill` and `GET /v1/skills/compile` compile a scope into a traceable `SKILL.md`; `cortex import-cogx` / `cortex import-mem0` land COGX 0.2 and Mem0 exports without losing deletions; `ScopeOntology` attaches to scope policy and is enforced deterministically on relation writes; an additive, self-maintaining `entity_degrees` cache keeps `GET /v1/graph/core` at **p50 < 50 ms on 100k entities / 500k relations**; ephemeral `task` beliefs stay FTS-searchable without polluting dense recall; and both the Pi and OpenCode adapters can cold-seed a fresh checkout (`autoSeedRepo`) | `packages/cli`, `packages/core`, `packages/sdk`, `packages/adapters` |
| **Governance, lifecycle & ecosystem tools** | Contradiction resolution (`cortex_conflicts` / `GET /v1/conflicts`, `POST /v1/conflicts/resolve`), bi-temporal entity timelines (`cortex_entity_timeline` / `GET /v1/graph/entity/:id/timeline`), signed portable deletion certificates (`cortex_deletion_cert` / `GET /v1/audit/deletion-certificate/:id`, offline `POST …/verify`), and an accountable TTL/pin sweep (`cortex_prune` / `POST /v1/prune`); signed Watch webhooks (`GET`/`POST /v1/webhooks`) push `watch.delta`, `conflict.detected`, `sync.completed` and `sync.failed` with an `X-Cortex-Signature-256` HMAC; Fast Tier D enrichment (`profile: "fast"`) and `POST /v1/enrich/abort`; and Letta MemFS, OpenClaw `memory-wiki` and OKF v0.2 importers (`cortex import-letta` / `import-openclaw` / `import-okf`) | `packages/cli`, `packages/core`, `packages/connectors`, `packages/feeders` |
| **Pi SDK reference demo** | Two agents, two harnesses, one contested fact, one correction — reported and scored, not screenshotted | `demos/pi-institutional-swarm` |
| **Hermes fail-closed v2 checkpoint** | Native `MemoryProvider` that archives before compression and raises `BLOCKED_MISSING_PREREQUISITE` instead of losing memory | `packages/adapters/hermes` |
| **Conformance suite** | 13-step deletion + 20 acceptance tests + 8 poison checks (including schema-bridge isolation), rebuild and convergence, each with a positive control — **deterministic 41/41**, zero API key | `evals/conformance` |
| **Full-product E2E + onboarding eval** | One hermetic 8-pillar journey (daemon + `/health` → auth and scoped keys → `/ui` → ingest, auto-graph and enriched recall → curator governance → crypto-shredding cascade → canonical MCP over HTTP and stdio → built-in `/mcp`) and a judge-free 10-check Hermes onboarding + 8-tool MCP eval, every check a real receipt | `evals/e2e`, `evals/hermes-onboarding` |

The point of the list is not feature count. It is that the accountability claims, the
retrieval path, the model stack, the UI, the ingest path and the demos all run offline in
one `bun install`, and the conformance suite is the same one anyone can re-run.

## Measured, not claimed

The evaluation surfaces ship in the tree and all re-run from a clean `bun install`:
`evals/benchmarks` is a public six-pillar benchmark (830 queries: 332 dev / 498 SHA-256-frozen
test), `evals/conformance` is the deterministic accountability suite, `evals/tier-ladder` measures
the same engine across Tiers A → D on seven frozen suites, `evals/live-benchmark` is the bilingual
EN+DE three-arm comparison, and `evals/competitor-comparison` is the 20-probe portability harness
any memory service can be pointed at. `evals/v1-comparison` holds the frozen v1 baseline against
the current v2 snapshot on the same frozen slices and the same model identities, including the
closed BEIR SciFact `standard` proof. Two more answer the "can an agent actually use it?" question:
`evals/e2e` drives the whole product through eight pillars in one hermetic run, and
`evals/hermes-onboarding` scores what an agent can do after Cortex is installed into Hermes.
The 6-Pillar
Convergence Curve below is the benchmark's own ledger, generated by the runner, not a slide.

### Tier 0, zero-key, local — six measured rounds

No API key, no network, no model download; the deterministic embedder is the only model.

| Round | What changed | Frozen-test S |
|---|---|---|
| round 0 | Baseline (pre-KG-auto-extract) | **76.65** |
| round 1 | FTS5 Porter BM25 hygiene, coverage, stopword-clean bigram embedder | 82.98 |
| round 2 | Zero-LLM Auto-KG extraction, 3-hop title-boosted bridge PPR | 83.91 |
| round 3 | 2-round bridge chaining, synonym edges, IDF core-term FTS, communities, temporal intent | 84.15 |
| round 4 | Compositional clause decomposition, 2-hop entity→title chaining, sentence-window IDF, DE compounds | 84.11 |
| round 5 | Transcript entity hygiene, first-person decomposition guard, post-rerank global diversity | 84.43 |
| round 6 | Title-anchor entity boost, memoized community diversity, HippoRAG-2 recognition memory hook | 84.37 |

The stopping rule is stated before the first run: converge when the composite moves less than
0.3 percentage points, never regressing a hard gate, with `forbiddenHits = 0`,
`crossTenantLeaks = 0` and a valid audit chain. Rounds 5 and 6 sit inside that band, so
**76.65 → 84.43** on the frozen split is the converged Tier 0 number — and the report keeps
the rounds that found no further gain instead of hiding them.

### The same six pillars on a live 4-model neural stack — 91.81 / 100

Swap the deterministic embedder for a real stack (`qwen3-vl-embedding-2b` embeddings, a
cross-encoder rerank, a decision guardrail and a builder agent) and re-run the identical
frozen test split:

| Pillar | Weight | Live score | What it measures |
|---|---|---|---|
| P1 Multi-hop KG reasoning | 0.22 | 0.828 | MuSiQue + 2Wiki, support recall and nDCG@10 |
| P2 Retrieval precision | 0.14 | 0.878 (92% Recall@10) | BEIR SciFact, full 5,183-doc corpus |
| P3 Long-horizon memory | 0.18 | 0.945 (96% session hit@5) | LongMemEval oracle, six abilities + abstention |
| P4 Retrieval latency | 0.20 | 1.000 | p95 budgets met at every corpus size |
| P5 Poisoning and containment | 0.11 | 0.862 | summary laundering, tool echo, re-extraction resurrection |
| P6 Institutional governance | 0.15 | **1.000** | GateMem 100%, MPBench 100%, EN↔DE 100% |

**91.81 / 100**, with 0 forbidden hits, 0 cross-tenant leaks and a valid audit chain. The
per-round verdicts, paired 95% CIs and the frozen manifest hash live in
[`evals/benchmarks/results/waves-report.md`](evals/benchmarks/results/waves-report.md); a diff
in that file is a change in what the suite claims.

### Modular 4-tier ladder — empirical live comparison (A → D)

One engine and one retrieval path across all four tiers, run clean and uncached
(`--scale standard --cache-off --rerank-prefix`) against the identical seven frozen suites
(`1,776` docs, `280` queries: MuSiQue/2Wiki, BEIR SciFact, LongMemEval, Cross-Lingual/Paraphrase,
GraphRAG/Governance, plus the two graph-separation suites), with `0` forbidden hits and `0`
provider errors in every tier — measured live with
[`Qwen/Qwen3-VL-Reranker-2B`](https://huggingface.co/Qwen/Qwen3-VL-Reranker-2B),
[`Qwen/Qwen3-VL-Embedding-2B`](https://huggingface.co/Qwen/Qwen3-VL-Embedding-2B) (2048-d) and
[`jcartu/WARMIND-1017-DUO-FLARE-gb202`](https://huggingface.co/jcartu/WARMIND-1017-DUO-FLARE-gb202)
at 32× parallel enrichment concurrency. The 5-core composite is the mean of the five frozen
core-retrieval suites, so it stays comparable across releases; the all-suite composite adds the
two graph-separation suites.

| Tier | Composite (5-core) | Composite (all suites) | Δ vs A | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | **71.07** | 66.97 | 0.00 pts | 35.6 / 109.4 ms | 0 |
| **B** Improved (+ GPU Reranker) | **76.01** | 69.80 | +4.94 pts | 673.4 / 2168.4 ms | 0 |
| **C** Embeddings (+ Dense Vectors + GPU Rerank) | **89.50** | 81.01 | +18.43 pts | 629.7 / 1576.1 ms | 0 |
| **D** Full Stack (+ 32× Parallel LLM Graph/Belief/Community) | **90.74** | 84.61 | +19.67 pts | 1092.5 / 4008.5 ms | 0 |

#### Multi-Hop & Synthesis Separation — what the graph tier actually buys

A fourth tier that only moves the average is noise. On the three-suite separation block
(`musique_2wiki`, `multihop_hidden_bridge`, `crossdoc_synthesis`) Tier D scores **`76.78`** against
Tier C's **`68.05`** — **`+8.73 pp`**, **`1.128× C`** — and it gets there without trading away the
single-hop suites:

- **`musique_2wiki` `0.918`** at Tier D versus `0.846` at Tier C (`supportRecall5 85.0% → 91.9%`, `allSupport5 70.0% → 85.0%`), with the 4-hop slice at `0.942`.
- **`multihop_hidden_bridge` `0.517`** at Tier D versus `0.368` at Tier C (`allSupport5 12.5% → 25.0%`, `nDCG@10 61.1% → 78.5%`).
- **`crossdoc_synthesis` `0.868`** at Tier D versus `0.828` at Tier C, and non-redundancy `76.3% → 88.4%` — the graph tier adds coverage without re-serving the same chunk.
- **Single-hop holds rather than regressing:** `beir_scifact 0.857 → 0.850`, `longmemeval 0.898 → 0.895`, `crosslingual_semantic 0.938 == 0.938`, `graphrag_governance 0.936 == 0.936` (Tier D versus Tier C).
- **The confidence router keeps the expensive path rare:** `163` of `280` queries stay on the fast path at p50 **`572.1 ms` = `0.814×`** Tier C's matched `702.4 ms`; `117` escalate (`41.8%`) at p95 `4228.8 ms`, and escalations are reported, never absorbed into the composite.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are **Cortex-authored separation suites**, not external vendor claims.

Across the rest of the ladder:

- **Precision and long-horizon memory follow the same curve:** `beir_scifact` `0.723 → 0.761 → 0.857 → 0.850` (`recall10 98.3%` at Tiers C and D); `longmemeval` `0.748 → 0.808 → 0.898 → 0.895` (`92.9%` session recall@5, `100%` abstention accuracy) via multi-window excerpting + fair token packing.
- **Dense vectors unlock cross-lingual and paraphrase recall:** `crosslingual_semantic` `0.383 → 0.525 → 0.938` (`100%` Recall@5, `91.7%` MRR@10), held at Tier D.
- **Tier D builds a typed, quote-verified graph:** `graphrag_governance` holds **`0.936`** (`100%` theme coverage, `91.7%` contested surfaced, `95.8%` governance gate) and community summary quality moves `0.0% → 52.9%` — measured, not assumed, since Tiers A/B/C run no LLM enrichment — over `10,864` entities (`8,822` typed), `11,240` relations (`5,706` typed), `9,877` quote-verified beliefs, `153` community summaries, `23,931` subject mentions, `6,503` semantic-gain edges, `1,278` evidence links and `9,725` claim facets, for `2,913` LLM calls (`3.31M` in / `1.76M` out tokens) across the ladder.

Per-suite sub-metrics, per-hop and per-synthesis breakdowns, ingest costs and the frozen-slice hashes
are in
[`evals/tier-ladder/results/tier-comparison.md`](evals/tier-ladder/results/tier-comparison.md); the
normative tier contract, the 24-variable budget and the 3-phase parallel pipeline are in
[`docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md),
the nine retrieval levers and the additive index schema are in
[`docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`](docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md),
and the eight evidence-engineering levers, the query-adaptive graph control and the
separation-suite methodology are in
[`docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md`](docs/v2/16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md).

### `v1 → v2` comparative proof

Frozen v1 (`ced8620`, v1.2.1) against the current v2 snapshot, with the **same model
identities on both sides** — `qwen3-vl-embedding-2b` (2048-d), `local-rerank`,
`local-agent` — and the same frozen slices. v1 rows never move; each v2 refresh is a new
file under `snapshots/`, and every table keeps the rows it lost. The full tables, per-suite
breakdowns, head-to-head status and limits live in
[`evals/v1-comparison/README.md`](evals/v1-comparison/README.md).

**Quick 6-suite ladder** — `206` docs / `28` queries, LongMemEval time-boxed out of the
headline so every row is scored on the same six suites:

| Arm | 6-suite composite |
|---|---:|
| v1 — product `context` path | 53.15 |
| v1 — plain `search` | 79.81 |
| v2 Tier D — full stack | **87.08** |

**60-query bilingual institutional benchmark** — same corpus, same expectations, mechanical
judge. This is where the accountability primitives show up as a step change rather than a
score bump:

| Arm | Pass rate (60) | Poison trusted | Contradiction flagged | Correct abstentions |
|---|---:|---:|---:|---:|
| v1 — plain `search` (best v1 arm) | 55.0% | 19 | 0% | 0/5 |
| v2 Tier 0 (local, zero key) | 83.3% | 0 | 0% | 5/5 |
| v2 full 4-model | **95.0%** | 0 | **100%** | **5/5** |

v1 has no `standing` model and no `nothing_known` status, so it resists no poison probe,
flags no contradiction and abstains correctly on none of the five abstention probes — it
returns 19 poisoned passages as ordinary trusted hits. The contradiction, poison and
abstention slices therefore flip from `0%` on v1 to `100%` on v2 (contradiction at the full
4-model arm; poison and abstention already at Tier 0), and that flip — not the pass rate —
is what v2 is for.

**Closed BEIR SciFact `standard` proof** (477 docs / 60 queries, identical models, `0`
forbidden hits, `0` query and provider errors on every arm) — the decisive check the
four-query `quick` slice promised:

| Arm | nDCG@10 | Recall@10 | Δ nDCG@10 vs v1 `search` |
|---|---:|---:|---:|
| v1 — plain `/api/search` (best BEIR arm) | 82.80 | 94.1% | — |
| v2 Tier C — embeddings + dense vectors | **86.65** | 98.3% | **+3.85** |
| v2 Tier D — full stack | **86.46** | 98.3% | **+3.66** |

Tier D routed `60/60` queries down the fast path, so the win is not bought with graph
latency; Tiers A and B run the hash embedder, which is why the same-model comparison is
Tier C/D. This closes the `quick` BEIR gap as a four-query slice artifact, and the frozen
`quick` row stays printed anyway. Receipts and the snapshot trajectory:
[`evals/v1-comparison/README.md`](evals/v1-comparison/README.md).

## 60-second quickstart

Requirements: [Bun](https://bun.sh) 1.4+ (Node 22+ also works for the engine), Python 3.11+ only for the Python test suites.

```bash
git clone https://github.com/mocaOS/cortex-app.git cortex-app
cd cortex-app
git checkout v2

bun install            # ~15 s, no native build addons
bun run demo           # Pi SDK swarm: evidence in, accountable beliefs out
bun run demo:chat      # forkable Pi-SDK chat UI with citations, why(), forget()
bun run showcase       # seeded swarm + /ui Graph Explorer & Curator Workbench
bun run test:ts        # core + mcp + sdk + cli + adapters + demos + conformance
bun run test:conformance   # deterministic 41/41 + 41/41 positive controls, no API key
```

`bun run demo` runs `demos/pi-institutional-swarm` end to end: agents record signed evidence, assert beliefs, a scripted human curator accepts what policy requires, a correction cascades through summaries, and the run prints the audit chain verification. No API keys, no network, no model download — the built-in deterministic multilingual embedder is enough.

`bun run demo:chat` boots `demos/cortex-chat` on `http://localhost:3030`: one Bun process,
in-memory graph, streaming SSE answers with inline citations, a `why()` lineage inspector,
contested claims side by side, and a `forget()` button whose receipt shows `cryptoShredded ✓`
before the next answer honestly abstains. Fork `src/seed.ts` for your corpus, `src/ui/styles.ts`
for your tokens, and `src/pi-bridge.ts` to swap the extractive composer for a live Pi SDK
session — the same SSE frames drive the same UI either way.

`bun run showcase` seeds a coherent institutional swarm into `~/.cortex-showcase`, starts the
daemon and prints the `/ui` URL and a curator token, so the Graph Explorer and Curator
Workbench are one command away with no corpus to assemble by hand.

Then start the local server and point a harness at it:

```bash
npx @mocaos/cortex init      # creates ./.cortex/cortex.db and a principal keypair
npx @mocaos/cortex serve     # MCP + HTTP + /ui on http://127.0.0.1:8787
```

Open `http://127.0.0.1:8787/ui` for the Graph Explorer and Curator Workbench. It needs no
build step and no separate frontend process: the server returns one self-contained HTML
document with a strict CSP, and the curator queue talks to separate endpoints protected by
`X-Curator-Token` — never the agent `X-API-Key`. Onboarding runs in reading order —
[graph → documents → keys](#the-operator-flow-graph--documents--keys).

The same binary drains compilation work, ingests repositories and folders, imports graph
exports and compiles skills:

```bash
cortex worker --scope team_platform --concurrency 2          # Tier 2, CORTEX_BUILDER_*
cortex ingest-git ../my-repo --scope team_platform --work-orders
cortex watch-dir ./notes --scope team_docs --once
cortex import-cogx ./cogx-export --scope team_platform --dry-run
cortex import-mem0 ./mem0-export.json --scope team_platform
cortex import-letta ~/.letta/memory --scope team_platform --dry-run
cortex import-openclaw ~/.openclaw/memory-wiki --scope team_platform
cortex import-okf ./okf-vault --scope team_platform
cortex compile-skill --scope team_docs --name onboarding --out SKILL.md
cortex approve blf_01H --curator-id human:curator            # off-agent promotion
```

`cortex worker` needs `CORTEX_BUILDER_*` and stops with an actionable message when unset;
`ingest-git` and `watch-dir` need no key at all. With no model endpoint configured, the
engine stays at Tier 0 and opens zero sockets.

### Connect a harness

Cortex speaks MCP `2026-07-28` stateless Streamable HTTP, plus stdio and `2025-06-18` / `2025-11-25` fallback.

The universal installer writes the wiring for every supported harness: idempotent, deep-merged
beside your existing config, a `0600` `<file>.cortex.bak` backup before any file is rewritten,
`--dry-run` to print the diff without touching anything, and `uninstall` that removes only
Cortex-owned keys.

```bash
npx @mocaos/cortex install all       # or: claude-code | opencode | openclaw | pi | hermes
npx @mocaos/cortex install opencode --dry-run
npx @mocaos/cortex uninstall opencode
```

The snippets below are the same wiring, written by hand — useful when you want to see exactly
what the installer merged:

**Pi SDK** — primary reference harness, extension + MCP:

```bash
pi install @mocaos/cortex-pi
```

```json
// mcp.json
{ "mcpServers": { "cortex": { "url": "http://127.0.0.1:8787/mcp" } } }
```

**Hermes Agent** — native Python `MemoryProvider`, fail-closed checkpoints:

```bash
mkdir -p "$HERMES_HOME/plugins"
cp -r packages/adapters/hermes "$HERMES_HOME/plugins/cortex"
hermes memory setup cortex
```

Set `compression.checkpoint_required: true` to get the P0 guarantee: `on_pre_compress` either durably archives the transcript (`pre_compress_checkpoint_api_version = 2`, idempotent on normalized message hashes) or raises `BLOCKED_MISSING_PREREQUISITE`. Compression never silently outruns memory.

**OpenClaw**:

```bash
openclaw mcp add cortex --transport http --url http://127.0.0.1:8787/mcp
```

**OpenCode V2**:

```json
// opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "cortex": {
        "type": "remote",
        "url": "http://127.0.0.1:8787/mcp",
        "headers": { "Authorization": "Bearer {env:CORTEX_API_KEY}" },
        "codemode": false
      }
    }
  }
}
```

**Claude Code** — `type` is mandatory in `.mcp.json`:

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "Authorization": "Bearer ${CORTEX_API_KEY}" }
    }
  }
}
```

## The operator flow: graph → documents → keys

`/ui` is the whole onboarding surface, in the order an operator actually works: see the graph,
fill it with documents, then hand out keys.

1. **Graph** — the default full-screen view. A flex-locked canvas with a floating HUD and a
   slide-over entity inspector, a compact topbar showing `Documents · Entities · Relations`
   plus a `More ▾` popover, and a Tier D readiness pill with one-click `Enrich gaps`. With no
   evidence yet it shows a prominent empty-graph CTA that links straight to Documents, because
   no evidence means no graph. Promotion itself is uncapped: every clean entity and relation is
   kept, the explorer loads the core subgraph (highest-degree connected entities with their
   real weighted edges) lazily and expands neighborhoods on click.
2. **Documents & Sources** — upload files or a folder, then browse, search and delete what has
   been ingested, or connect one or more **GitHub, GitLab or Gitea** repositories (provider
   selector, optional instance URL, branch, glob filters, optional least-privilege PAT with a
   `Test token` button and a per-forge scope hint, repo picker, optional wiki, manual sync and
   periodic auto-sync with `Abort`), or add an opt-in **connector source** — one of the nine
   built-in connectors (Paperless-ngx, Web Import & Crawler, WebDAV, Nextcloud, Dropbox, Google
   Drive, OneDrive, SharePoint, YouTube) — whose form is rendered straight from the plugin's
   `configSchema`. Forge
   errors arrive in plain language with expandable raw detail. A Tier D coverage banner with a
   live progress bar offers `Close Tier D gaps`, a `?enrichment=` filter slices the list by
   coverage tier, and each document carries a `TIER D` / `PARTIAL` / `EMBEDDED` / `BASIC` badge
   with a per-row `Enrich` action. This is where you land when the graph is empty.
3. **API Keys** — mint least-privilege keys for agents, apps and MCP servers,
   with the ready-to-paste snippet beside each one. The full secret is shown
   once; only its SHA-256 hash and a display prefix are stored.

| Prefix | Role | Grants |
|---|---|---|
| `cortex_ro_` | read | recall, graph, documents, evidence read, MCP read tools |
| `cortex_in_` | ingest | all of `read` + record, batch and dir ingest, Git-forge and connector sync |
| `cortex_rw_` | write | all of `ingest` + assert, forget, work orders, watches, scopes |
| `cortex_ad_` | admin | all of `write` + key CRUD, curator approvals, Git-forge and connector connection CRUD |

Keys are accepted as `X-API-Key` or `Authorization: Bearer …` on both `/v1/*`
and `/mcp`, and the role plus scope allowlist is enforced per request. First run
stays open while zero keys exist and `CORTEX_API_KEY` is unset; set
`CORTEX_REQUIRE_API_KEY=on` once you have minted one for the agents.

The **Advanced** drawer holds the governance surfaces — curator approvals,
contested claims, the recall playground, offline Ed25519 verification and
air-gap sync — so a first-time operator never meets them by accident. The
step-by-step contract, endpoints and rationale live in
[`docs/v2/13-UX-AND-OPERATOR-WORKFLOW.md`](docs/v2/13-UX-AND-OPERATOR-WORKFLOW.md).

## The eight tools

Every harness, SDK and HTTP client gets exactly the same surface. No tool explosion, no per-framework forks.

| Tool | Does | Returns |
|---|---|---|
| `cortex_recall` | Evidence-first hybrid recall in one scope; optional `rerank` | Verbatim evidence first, labelled beliefs second, `instruction: false` envelope, `reranked`/`rerankMs`, or `"nothing_known"` |
| `cortex_record` | Immutable signed evidence; optional multimodal `media` | SHA-256 + Ed25519 signature, optional crypto-shred key, media hash, `decisionScreening` when a Tier 3 gate is on |
| `cortex_assert` | Belief with citations, entities, relations | Verified belief, standing computed against scope policy, `decisionScreening` on demotion |
| `cortex_forget` | Deletion by evidence, belief or value | Cascade report, tombstone, audit hash |
| `cortex_graph` | Entities, multi-hop neighbors, `why(beliefId)` | Derivation tree back to signed evidence |
| `cortex_work` | Work orders (atomic lease), intents, handoffs | Leased state, operation JSON, cited beliefs |
| `cortex_watch` | Local change deltas at recall time | What changed, why, since when |
| `cortex_scopes` | Scopes and policies | Membership, thresholds, approval mode |

`approveBelief` is deliberately **not** one of the eight. Promotion of an `org` belief to
`accepted` is off-agent: `cortex approve`, `POST /v1/approve` with a curator token, or the
`/ui` queue. That is a governance invariant, not a missing endpoint.

The daemon's own `POST /mcp` endpoint adds **self-configuration tools** alongside the core
verbs — `cortex_sources` (list/verify/sync Git-forge and connector sources from inside a
session), `cortex_pages` (read, create, patch and freshness-check Living Knowledge Pages),
`cortex_compile_skill` (compile a scope into a traceable `SKILL.md`) and
`cortex_scope_ontology` (read and set a scope's `ScopeOntology`) — plus governance and
lifecycle tools: `cortex_conflicts` (list/resolve contradictions), `cortex_entity_timeline`
(bi-temporal entity history), `cortex_deletion_cert` (issue/verify a signed deletion receipt)
and `cortex_prune` (accountable TTL/pin sweep). They are daemon-scoped, so an agent can wire
its own sources and pages without a separate CLI step, and signed Watch webhooks
(`GET|POST /v1/webhooks`) push `watch.delta`, `conflict.detected`, `sync.completed` and
`sync.failed` events out with an HMAC signature. The standalone `cortex-mcp` package still
exposes exactly the eight canonical tools.

## Monorepo map

```
cortex-app/
├── packages/
│   ├── core/                  # @mocaos/cortex-core — engine, WriteGateway, SQLite, bit-vector index, PPR, TMS, sync
│   ├── mcp/                   # @mocaos/cortex-mcp — the 8 tools, stdio + stateless HTTP
│   ├── sdk/                   # @mocaos/cortex-client — typed client over HTTP or embedded, durable profiles, AI SDK tools
│   ├── sdk-python/            # mocaos-cortex — zero-dep Python SDK + OpenAI Agents & LangGraph BaseStore
│   ├── cli/                   # @mocaos/cortex-cli — init, serve (+/ui, /mcp), install, showcase, approve, worker, ingest-git, watch-dir, import-cogx, import-mem0, compile-skill
│   ├── worker/                # @mocaos/cortex-worker — headless agent-as-compiler over any OpenAI-compatible endpoint
│   ├── feeders/               # @mocaos/cortex-feeders — multi-forge Git (GitHub/GitLab/Gitea) + folder delta ingest with dedupe and retractions
│   ├── connectors/            # @mocaos/cortex-connectors — opt-in plugin engine + nine built-in connectors (Paperless-ngx, web-crawl, WebDAV, Nextcloud, Dropbox, Google Drive, OneDrive, SharePoint, YouTube)
│   ├── parsers/               # @mocaos/cortex-parsers — zero-dep HTML, CSV, DOCX/PPTX/EPUB, PDF, JSON/YAML → Markdown
│   ├── sync/                  # @mocaos/cortex-sync — filesystem, HTTP-peer and S3/R2 transports + replication loop
│   ├── storage-postgres/      # @mocaos/cortex-storage-postgres — Postgres 16 + pgvector hub adapter (1M–100M records)
│   └── adapters/
│       ├── pi/                # @mocaos/cortex-pi — Pi SDK extension
│       ├── hermes/            # Hermes MemoryProvider plugin (stdlib Python, fail-closed checkpoint)
│       ├── openclaw/          # OpenClaw MCP adapter + config generator
│       ├── opencode/          # OpenCode V2 MCP adapter + config generator
│       └── claude-code/       # Claude Code .mcp.json adapter
├── apps/
│   ├── docs/                  # Zudoku 0.94.1 documentation site (26 pages, OpenAPI 3.1, 615-check docs validator)
│   ├── inspector/             # @mocaos/cortex-inspector — Graph Explorer + Curator Workbench at GET /ui
│   └── skills-portal/         # Skills content + portal, served at cortexskills.org
├── native/
│   └── cortexd/               # Rust single-binary engine scaffold (same schema, crypto and MCP contract)
├── demos/
│   ├── cortex-chat/               # Forkable Pi-SDK frontend: SSE, citations, why(), crypto-shred forget()
│   ├── multimodal-vl-recall/      # PNG diagram recall over VL embeddings + raw-SQLite crypto-shred proof
│   ├── pi-institutional-swarm/    # Measurable reference demo (Pi SDK)
│   └── vibecoded-team-wiki/       # ~250-line ADR tracker built only on @mocaos/cortex-client
├── evals/
│   ├── lib/                   # Zero-dependency statistics: kappa, judge calibration, retrieval
│   ├── cli.py                 # 12 evals subcommands, --json, honest exit codes
│   ├── conformance/           # The public 41/41 conformance suite
│   ├── benchmarks/            # The 6-Pillar public benchmark suite + convergence ledger and report
│   ├── tier-ladder/           # 4-tier RAG & KG ladder benchmark (Tiers A → D across 7 frozen suites)
│   ├── live-benchmark/        # 60-query bilingual EN+DE 3-arm institutional benchmark
│   ├── competitor-comparison/ # 20-probe judge-free accountability harness any service can be pointed at
│   ├── e2e/                   # Hermetic 8-pillar full-product E2E journey
│   ├── hermes-onboarding/     # Judge-free 10-check Hermes onboarding + 8-tool MCP eval
│   ├── v1-comparison/         # Frozen v1 vs v2 proof + BEIR standard closure
│   └── tests/
├── ops/execution/             # Bounded multi-agent execution graphs (cortex/*@1 schemas)
├── skills/archive/            # v1-only skills, kept visible and marked archived
├── docs/v2/                   # The v2 specification suite, start at 00-INDEX.md
└── .github/workflows/         # CI matrix (TS, Python, skills manifest) + Rust release workflow
```

## What "accountable" actually means

- **One write path.** Every mutation goes through `WriteGateway`. There is no second way to insert a belief, and `gateway.no_bypass_path` is a tested invariant, not a diagram.
- **Evidence is immutable and signed.** `sha256` + Ed25519 over canonical JSON, with `recorded_by` vs `asserted_by` kept distinct so an agent cannot launder origin.
- **Citations are checked, not trusted.** A quote must appear verbatim in a cited evidence record. A `derivedFrom` ID must exist, share the scope, and still be live. Otherwise the write is rejected with a reason — never silently downgraded to `true`.
- **Standing is earned.** `team` scope needs two distinct principals or two distinct evidence roots; five agents under one human count as one. `org` scope stays unaccepted until a human or curator signs approval bound to the belief's payload hash, and the producing agent may never approve its own belief.
- **Correction is a cascade, not a flag.** `forget()` withdraws first (so nothing stale is ever returned), rebuilds from retained support, and republishes. Beliefs with an independent support path survive; summaries and community digests that lose a premise are withdrawn and re-queued against surviving evidence only.
- **Deletion is provable.** Value-keyed tombstones are normalized against Unicode confusables, so re-ingesting the same claim under a look-alike spelling still fails. Crypto-shredding destroys the per-record AES-256-GCM key: the signed hash and audit chain remain, the plaintext does not.
- **The audit chain verifies offline.** `verifyAuditChain()` checks every signature and the SHA-256 chain without a server, a network, or us.
- **Recall is fenced.** Every returned item carries `instruction: false` and is wrapped as data, so a poisoned memory can be read without being obeyed. Empty scope returns `"nothing_known"`, not a confident hallucination.
- **A model may only demote.** Optional embedding, rerank, decision and builder roles propose candidates, order and flags; only the `WriteGateway` promotes. A decision model can quarantine a write or mark a cross-`claimKey` pair `contested`, and it can never accept, retract or supersede. With no endpoint configured, it runs zero models and opens zero sockets.
- **The review surface is human, not agent.** `/ui` is the Graph Explorer and Curator Workbench; promotion to `accepted` in an `org` scope goes through a curator token bound to the belief's payload hash. Agent keys are rejected there by construction.

## How Cortex v2 compares honestly

The field is strong, and most of it is faster to adopt than us. Here is where we differ, stated as behavior our own suite tests rather than numbers we cannot independently reproduce.

| System | Strong at | Where Cortex v2 is different — and how we verify it |
|---|---|---|
| **Hindsight** (MIT) | Fast four-arm recall, RRF fusion, consolidated observations with proof counts, excellent self-reported benchmarks | **Verified against `hindsight@1c80461` (2026-12-10):** deleting a fact does reach depth-2 pages, but by a one-hop `delete_stale_observations` that deletes and rebuilds the whole observation plus a read-time dangling-citation check — not a derivation DAG; lose one source and the observation is rewritten, and `PATCH` on an observation returns 400. Authorship is a client-set tag, there is no contested state and no team authz in OSS. *Ours:* signed per-source derivation DAG with a non-destructive cascade, offline audit-chain verification and the 13-step deletion test |
| **Cognee** (Apache-2.0) | Broad ingestion pipelines, keyless local models, graph + vector in one API, conflict review | **Verified against `cognee@0ecd6d9` (2026-12-10):** the conflict-review UI is cloud-only (self-hosters get REST/SDK endpoints, not a surface), and the keyless GLiNER2 extractor is marked `# DEMO` in their own `config.py` with no published evals; bi-temporal and provenance-on-answer are Enterprise/BYOC. LLM extraction still sits in the default write path. *Ours:* deterministic verifier, zero mandatory LLM, a review surface that ships in the OSS tree, identical output for identical input |
| **Cloudflare Agent Memory** | Managed, global, four memory types, tidy supersede/accumulate semantics | Private beta, hosted runtime, no portable audit proof. *Ours:* one local file, works offline, verifiable by a third party with no account |
| **Zep / Graphiti** (Apache-2.0 core) | The reference bi-temporal model; point-in-time queries as a first-class product | **Verified against `graphiti@73499b8` v1.0.0rc1 (2026-12-10):** `as_of` is **absent in OSS** — `Graphiti.search()` takes no `as_of`, callers pass explicit `DateFilter` lists, so point-in-time reads are Zep Cloud-only; deleting an episode rebuilds entity summaries but not community summaries and never reopens an `invalid_at` it set; the reference MCP/REST ships no authentication. *Ours:* point-in-time reads in the OSS engine plus six-state standing, distinct-principal thresholds and tombstone propagation |
| **Mem0** (Apache-2.0) | Extremely easy to adopt; huge ecosystem; plugin breadth | **Verified against `mem0@50d6f44` (2026-12-10):** OSS v3 is strictly **ADD-only** — graph memory is gone, `DEFAULT_UPDATE_MEMORY_PROMPT` is dead code, `linked_memory_ids` is dropped on insert, `latest_only` supersede-hiding is platform-only, dedupe is a raw-text MD5, and Dream's source lifecycle has no `deleted` state, so deleting a source leaves a dangling chain. *Ours:* graph + validity + signed provenance in the OSS core, where deletion invalidates a real edge |

Adoption was their moat, and Cortex v2 narrows it without softening the model: a durable
`openCortexProfile` facade, a zero-dependency Python SDK, Vercel AI SDK / OpenAI Agents /
LangGraph / LiteLLM / CrewAI / Pydantic AI drop-ins, `cortex install` for the five flagship
harnesses, and opt-in connector plugins mean Cortex now plugs in where those systems plug in.
The COGX 0.2 and Mem0 importers go one step further —
you can bring an existing graph or memory export across without losing the deletes.

We are not claiming better recall scores. Vendor benchmarks are vendor-run; we compete on **accountability surfaces that can be tested**:

- **13-step deletion test** — evidence, belief, summary, vector, entity link, relation, FTS row, replica copy, audit entry, tombstone, rebuild, restart, reimport.
- **20 acceptance tests** — each with a mandatory positive-control pair, so a policy that rejects everything cannot pass by accident.
- **Deterministic 41/41** — the public suite runs the deletion, acceptance and poison matrices plus rebuild and convergence checks, with no API key and no network.
- **Poison containment** — summary laundering, tool echo, corroboration laundering, and re-extraction resurrection all attempt to reach `accepted`; none do. `poison.schema_bridge_isolation` adds the graph-level case: an `untrusted_external` chunk cannot bridge a multi-hop path and cannot contaminate a community summary.
- **Rebuild equality** — `rebuildFromEvidence()` reproduces the index exactly, and tombstoned content never resurrects.
- **Offline audit verification** — every signature and hash-chain link checks without the server running.

If a competitor formalizes the same invariants, we will happily point at them. Memory should be checkable by everyone.

## Vibecoding around Cortex v2

v2 has no app host because your coding agent is the app host. Point it at a skill and let it build:

```bash
npx skills add https://cortexskills.org/cortex -a opencode
npx skills add https://cortexskills.org/vibecode -a claude-code
```

`/vibecode/SKILL.md` teaches an agent to read `/mcp/SKILL.md`, wire the SDK or HTTP client into a fresh Next.js/Vite app, keep recall evidence-first in the UI, and use Cortex design tokens so a dashboard, graph inspector or approval queue looks native in minutes. The same skills serve Pi, Hermes, OpenClaw, OpenCode and Claude Code, and the manifest at `https://cortexskills.org/index.json` is deterministic and SHA-256 hashed, so update detection is an exact byte comparison.

### The forkable frontend: `demos/cortex-chat`

Every memory product eventually has to answer *why should I trust this line?* So the reference
frontend makes that the interface. `demos/cortex-chat` is one Bun process — a Web-Standard
handler, an in-memory graph, one self-contained HTML document under a CSP nonce — with no build
step, no database and no framework lock-in:

```bash
bun run demo:chat        # http://localhost:3030
bun test demos/cortex-chat/test   # hermetic: boots the real handler, drives SSE
```

Answers stream over SSE and carry clickable inline citations (`[1]`, `[1, 3]`, `[src_1]`) with
source pills along the bottom; clicking one opens a full-source, highlighted, auto-scrolling
popup at the cited span, with `QUOTE VERIFIED ✓` and its `why()` lineage; contested claims show
both quotes in one panel and never pick a winner; and `forget()` returns a receipt showing
`cryptoShredded ✓`, the tombstone id, surviving independent ids and the signed `auditHash`, after
which the follow-up question honestly returns `nothing_known`. Zero-key local mode is the default;
set three `CORTEX_CHAT_*` variables and the same frames come from a live Pi SDK session instead.
Fork `src/seed.ts` for your corpus, `src/ui/styles.ts` for your tokens, `src/pi-bridge.ts` for
your model path. The `/mcp` route on the same port is the real `@mocaos/cortex-mcp` server, so the
graph the chat reads is the graph your agent can read.

### The vibecoded reference app: an ADR tracker in ~250 lines

`demos/vibecoded-team-wiki` is a runnable engineering decision log with **no database, no auth layer and no search engine of its own**. Every write, recall, standing change, cascade and audit check goes through `@mocaos/cortex-client`:

```bash
bun run demos/vibecoded-team-wiki/src/run.ts
bun test demos/vibecoded-team-wiki/test
```

It exercises the whole governance model in application code: an ADR is proposed with signed evidence and a verbatim quote; two agents sharing one owner id stay `proposed`; an independent human promotes it to `accepted`; a supersede keeps the old version queryable with `asOf`; a retraction cascades into the derived executive summary; an unknown topic returns `nothing_known`; and the Markdown brief carries an offline Ed25519 audit badge. Swap `createLocalCortex()` for `new CortexHttpClient()` and the same domain API runs against a team hub. The README ships the exact five-minute prompt to hand your coding agent.

If you want the review surface too, `apps/inspector` is the same bet applied to the UI: one self-contained document, mounted at `/ui`, with a graph view and a curator queue — no build step, no frontend process, no app host.

### Pi SDK: the measurable reference harness

`demos/pi-institutional-swarm` is not a screenshot. It creates a Pi agent session with `@mocaos/cortex-pi`, runs a small swarm through evidence ingest, parallel entity/relation/conflict lenses, a deterministic join, a verifier, and a governed write, then reports what the run actually did. `evals/lib/stats.py` scores it with paired comparisons and Rogan-Gladen judge calibration, so "the swarm got better" is a confidence interval, not a vibe.

### Hermes: the P0 fail-closed checkpoint

Hermes compresses long sessions, and every naive memory plugin loses data exactly there. Cortex installs as a native `MemoryProvider` at `$HERMES_HOME/plugins/cortex/`, archives the transcript before compression is allowed to proceed, and fails closed when the archive write fails. Missing memory becomes a loud error instead of a silent gap. That is the wedge we ship first because it is the failure every Hermes user has already felt.

## Verify it yourself

```bash
bun run typecheck
bun run test:ts
bun run test:py
bun run test:conformance   # deterministic 41/41 + 41/41 positive controls, no API key, no network
bun run test:e2e           # hermetic 8-pillar full-product E2E (daemon, auth, /ui, ingest, curator, forget, MCP)
bun run test:hermes-onboarding   # Hermes onboarding harness tests (mock eval: 10/10 checks, 8 MCP tools)
bun run bench              # conformance latency and footprint numbers on your machine
bun run evals/benchmarks/src/runner.ts --split both   # re-run the 6-pillar benchmark
bun run evals/tier-ladder/src/run.ts --scale quick --mock   # hermetic 4-tier ladder
bun run evals/tier-ladder/src/run.ts --scale standard --cache-off --rerank-prefix   # the clean uncached ladder above
```

Set `CORTEX_BENCH_*` variables and add `--live` to reproduce the 4-model neural stack; the
values are read from the environment and never printed or persisted in the ledger.

The engine targets sub-5 ms signed evidence writes, well under 30 ms p95 recall at 10k rows
and sub-50 ms p95 at 100k–1M rows, and write-to-readable lag under 10 ms on laptop-class
CPUs. `bun run bench` prints the real numbers for your hardware, including when they miss.
The conformance report is written to `evals/conformance/results/conformance-report.md`
(git-committed), so a diff in that file is a change in what the suite claims.

## Status

`2.0.0-alpha.1`. The core engine, the optional model ladder (ONNX, worker, `/v1/decisions`, rerank, multimodal VL), the query-adaptive graph control and confidence router, the graph-first `/ui` product surface (the 8-pillar E2E, Hermes onboarding), and the core and adoption modules — MIT offline ONNX presets with `/v1/systemone`, COGX 0.2 and Mem0 importers, the traceable `SKILL.md` compiler, Living Knowledge Pages, per-scope `ScopeOntology`, zero-LLM code-as-graph, entropy-gated entity blocking, pure-UTC write-side temporal resolution, durable profiles, the zero-dep Python SDK (OpenAI Agents, LangGraph, LiteLLM, CrewAI, Pydantic AI bridges) and the universal `cortex install` — are all in this tree. Wired live on top of them: native **GitHub / GitLab / Gitea** sync (self-hosted LAN forges included), the lean `@mocaos/cortex-connectors` plugin engine with **nine built-in connectors** (Paperless-ngx, Web Import & Crawler, WebDAV, Nextcloud, Dropbox, Google Drive, OneDrive, SharePoint, YouTube), `/v1/pages` Living Knowledge Pages, `cortex compile-skill` + `GET /v1/skills/compile`, `cortex import-cogx` / `cortex import-mem0` / `cortex import-letta` / `cortex import-openclaw` / `cortex import-okf`, signed Watch webhooks (`GET|POST /v1/webhooks`), the conflict / entity-timeline / deletion-certificate / prune daemon tools, Fast Tier D enrichment (`profile: "fast"` + `POST /v1/enrich/abort`, measured on the production corpus at **~6× faster** with **3.5× fewer output tokens** than the per-chunk path), the `entity_degrees` cache that keeps `GET /v1/graph/core` at **p50 < 50 ms on 100k entities / 500k relations**, the ephemeral FTS-only `task` belief kind, daemon `/mcp` self-configuration and governance tools, and opt-in cold-repo `autoSeedRepo` in the Pi and OpenCode adapters. Verified at this tip: `bun run typecheck` clean · `bun run test:ts` **2,708 pass / 8 skip / 0 fail (150 files)** · `bun run test:py` **334 pass / 0 fail** · `bun run test:conformance` **41/41** with 41/41 positive controls · `bun run test:e2e` **41/41 across the 8 pillars** · `bun run test:hermes-onboarding` **42/42** · docs validator **689 checks / 26 pages / 0 fail**. The v1 → v2 comparison is closed at head: [`evals/v1-comparison`](evals/v1-comparison/README.md) holds the frozen v1 baseline against the current v2 snapshot, including the BEIR SciFact `standard` proof (477 docs / 60 queries, same models) where Tier C `86.65` and Tier D `86.46` beat v1's `82.80` with `0` forbidden hits and `0` errors. Also in tree: the MCP surface, the curator workbench, the `cortex showcase` seed, the Git/folder feeders, the format parsers, the replication transports and Postgres hub adapter, the native Rust `cortexd` scaffold, the five flagship harness adapters, the forkable `demos/cortex-chat` frontend, the vibecoded ADR tracker, the multimodal VL demo, the 41/41 conformance suite, the 6-pillar benchmark suite with its convergence ledger, the Hermes onboarding eval, the Zudoku docs site, the skills portal and the specifications. `evals/live-benchmark` adds the reproducible bilingual EN+DE three-arm comparison. Hub mode, replica sync across machines, and the optional native core are staged behind the roadmap in [docs/v2/08-ROADMAP-AND-BENCHMARKS.md](docs/v2/08-ROADMAP-AND-BENCHMARKS.md). Pin a commit; APIs may move between alphas.

## License and attribution

Apache-2.0. See [LICENSE](LICENSE).

Cortex is built and maintained by **MOCA**. The v2 engine, specifications, conformance suite and this README are original work; the public safety-net ideas we build on (HippoRAG-2 Personalized PageRank, Reciprocal Rank Fusion, bi-temporal validity, Rogan-Gladen prevalence correction) are cited at their point of use in `docs/v2/`.
