<div align="center">

# Cortex v2

**Accountable Institutional Knowledge Graph for Agent Swarms**

Memory an organization can check: every belief traces to signed evidence, every acceptance names who allowed it, and every correction cascades deterministically through every derived artifact — running in milliseconds on your own machines over MCP.

![TypeScript](https://img.shields.io/badge/TypeScript-Bun%20%2F%20Node%2022%2B-3178C6)
![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB)
![Storage](https://img.shields.io/badge/Storage-embedded%20SQLite%20%2B%20FTS5-003B57)
![Conformance](https://img.shields.io/badge/conformance-40%2F40-brightgreen)
![License](https://img.shields.io/badge/License-Apache--2.0-D22128)

[Specification](docs/v2/00-INDEX.md) · [Quickstart](#60-second-quickstart) · [Benchmarks](#measured-not-claimed) · [Monorepo map](#monorepo-map) · [How it compares](#how-cortex-v2-compares-honestly) · [Skills](https://cortexskills.org)

</div>

---

## The one-sentence version

Most memory layers store **what an agent said**. Cortex v2 stores **what an organization is willing to stand behind** — an immutable, signed evidence record underneath every belief, an explicit standing for that belief, a named human behind every org-level acceptance, and a deletion path that provably reaches every summary, vector, edge, replica and cached projection derived from it.

That is the whole product. Everything below is machinery in service of that sentence.

## Why v2 exists

Cortex v1 was a correct idea with too much attached to it. The graph was real, the provenance was real, but the deployment was a mandatory multi-service stack — a 9 GB Neo4j image, Next.js, nginx, a chat harness, an in-instance apps host, and a server-side extraction bill that grew with every document. Builders had to adopt our app platform to get our memory.

Cortex v2 drops the platform and keeps the accountability. The engine is a single embedded SQLite file with FTS5 and quantized vectors. There is no Docker requirement, no mandatory server LLM call, no chat UI, and no app host. Agents reach it over MCP; humans reach it over the same eight tools, the TypeScript SDK, HTTP, or the CLI; and builders vibecode their own apps around it instead of inside it.

### v1 → v2, precisely

| | Cortex v1 | Cortex v2 |
|---|---|---|
| **Runtime** | Mandatory Neo4j + Next.js + nginx stack | One embedded SQLite file (`bun:sqlite` / `node:sqlite`), WAL + FTS5, zero Docker |
| **Footprint** | ~9 GB graph service, multi-container | Single-digit MB per 10k beliefs, sub-ms FTS5 lookups |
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

## The full showcase surface

Everything below is in this tree and runnable today — no paid tier, no hosted service, no
API key required for the default path.

| Surface | What it does | Where |
|---|---|---|
| **Embedded engine** | One SQLite file (WAL + FTS5), five recall arms, signed evidence, six standings, tombstones, audit chain | `packages/core` |
| **In-memory bit-vector + PPR** | Sign-bit vectors scanned by XOR+popcount, then exact rescore; bounded 2-hop PPR ego-graph (≤ 180 nodes / ≤ 480 edges) — **recall p95 well under 30 ms at 10k rows** on laptop-class CPUs | `packages/core/src/{vector-index,engine}.ts` |
| **`/ui` Graph Explorer & Curator Workbench** | Zero-build, self-contained HTML: Step 1 documents & GitHub sources, Step 2 lazy core/neighborhood graph with real weighted edges, Step 3 scoped API keys; plus a minimal **3-Light Stack Indicator** (`Rerank (CPU/GPU)` · `Embeddings` · `LLM Graph`) driven by `/health` capabilities, a collapsible **Enrichment / Re-embed** drawer with live job progress, the pending + contested approval queue, and the offline Ed25519 audit badge — mounted at `GET /ui` before agent auth | `apps/inspector` |
| **Modular 4-tier ladder (Tiers A → D)** | One engine, four configurations set by environment only: **Tier A** Basic (built-in CPU reranker, zero keys) → **Tier B** GPU rerank over `/v1/rerank` → **Tier C** neural/multimodal embeddings plus `POST /v1/reembed` backfill → **Tier D** parallel 3-phase LLM graph/belief/community enrichment via `POST /v1/enrich` and `CORTEX_INGEST_CONCURRENCY=2..64`; upgrade is an env edit, no re-index, and the shared pair `CORTEX_LLM_BASE_URL` + `CORTEX_LLM_API_KEY` is inherited by every role | `docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md` |
| **Git + folder delta feeders** | Structural chunking, content-hash dedupe, rename/delete detection, signed evidence per change; `--work-orders` queues compilation instead of writing beliefs | `packages/feeders`, `cortex ingest-git`, `cortex watch-dir` |
| **Vibecoded ADR tracker** | A working team decision log in ~250 lines of application code, built purely on `@mocaos/cortex-client` — no database, auth layer or search engine of its own | `demos/vibecoded-team-wiki` |
| **`demos/cortex-chat` frontend boilerplate** | One Bun process, no build step, no database: streaming SSE answers with inline citations, a `why()` lineage panel, contested claims side by side, and a 1-click `forget()` that crypto-shreds the record and shows the erasure receipt. Fork it and rename it | `demos/cortex-chat` (`bun run demo:chat`) |
| **`bun run showcase`** | Seeds a coherent institutional swarm (bilingual runbooks, a contested claim, watches, intents, handoffs), starts the daemon and prints the `/ui` URL + curator token | `packages/cli/src/bin.ts` → `GET /ui` |
| **Pi SDK reference demo** | Two agents, two harnesses, one contested fact, one correction — reported and scored, not screenshotted | `demos/pi-institutional-swarm` |
| **Hermes fail-closed v2 checkpoint** | Native `MemoryProvider` that archives before compression and raises `BLOCKED_MISSING_PREREQUISITE` instead of losing memory | `packages/adapters/hermes` |
| **Conformance suite** | 13-step deletion + 20 acceptance tests + poison, rebuild and convergence, each with a positive control — **deterministic 40/40**, zero API key | `evals/conformance` |

The point of the list is not feature count. It is that the accountability claims, the
retrieval path, the model stack, the UI, the ingest path and the demos all run offline in
one `bun install`, and the conformance suite is the same one anyone can re-run.

## Measured, not claimed

Three evaluation suites ship in the tree and all re-run from a clean `bun install`:
`evals/benchmarks` is a public six-pillar benchmark (830 queries: 332 dev / 498 SHA-256-frozen
test), `evals/conformance` is the deterministic accountability suite, and `evals/tier-ladder`
measures the same engine across Tiers A → D. The 6-Pillar
Convergence Curve below is the benchmark's own ledger, generated by the runner, not a slide.

### Tier 0, zero-key, local — six measured waves

No API key, no network, no model download; the deterministic embedder is the only model.

| Wave | What changed | Frozen-test S |
|---|---|---|
| wave-0 | Baseline (pre-KG-auto-extract) | **76.65** |
| wave-1 | FTS5 Porter BM25 hygiene, coverage, stopword-clean bigram embedder | 82.98 |
| wave-2 | Zero-LLM Auto-KG extraction, 3-hop title-boosted bridge PPR | 83.91 |
| wave-3 | 2-round bridge chaining, synonym edges, IDF core-term FTS, communities, temporal intent | 84.15 |
| wave-4 | Compositional clause decomposition, 2-hop entity→title chaining, sentence-window IDF, DE compounds | 84.11 |
| wave-5 | Transcript entity hygiene, first-person decomposition guard, post-rerank global diversity | 84.43 |
| wave-6 | Title-anchor entity boost, memoized community diversity, HippoRAG-2 recognition memory hook | 84.37 |

The stopping rule is stated before the first run: converge when the composite moves less than
0.3 percentage points, never regressing a hard gate, with `forbiddenHits = 0`,
`crossTenantLeaks = 0` and a valid audit chain. Waves 5 and 6 sit inside that band, so
**76.65 → 84.43** on the frozen split is the converged Tier 0 number — and the report keeps
the waves that found no further gain instead of hiding them.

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
per-wave verdicts, paired 95% CIs and the frozen manifest hash live in
[`evals/benchmarks/results/waves-report.md`](evals/benchmarks/results/waves-report.md); a diff
in that file is a change in what the suite claims.

### Modular 4-tier ladder — empirical live comparison (A → D)

One engine and one retrieval path across all four tiers, run against the identical five frozen
suites (`1,223` docs, `200` queries: MuSiQue/2Wiki, BEIR SciFact, LongMemEval,
Cross-Lingual/Paraphrase, GraphRAG/Governance), with `0` forbidden hits in every tier — measured
live with [`Qwen/Qwen3-VL-Reranker-2B`](https://huggingface.co/Qwen/Qwen3-VL-Reranker-2B),
[`Qwen/Qwen3-VL-Embedding-2B`](https://huggingface.co/Qwen/Qwen3-VL-Embedding-2B) (2048-d) and
[`jcartu/WARMIND-1017-DUO-FLARE-gb202`](https://huggingface.co/jcartu/WARMIND-1017-DUO-FLARE-gb202)
at 32x enrichment concurrency.

| Tier | Composite | Δ vs A | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | **68.10** | 0.00 pts | 24.9 / 113.9 ms | 0 |
| **B** Improved (+ GPU Reranker) | **72.81** | +4.71 pts | 659.8 / 2128.2 ms | 0 |
| **C** Embeddings (+ Dense Vectors + GPU Rerank) | **85.85** | +17.75 pts | 735.4 / 2127.3 ms | 0 |
| **D** Full Stack (+ 32x Parallel LLM Graph/Belief/Community) | **88.04** | +19.94 pts | 1750.0 / 4951.9 ms | 0 |

- **Multi-hop and precision scale cleanly:** `musique_2wiki` `0.735 → 0.838` (`supportRecall5 85.0%`, `allSupport5 45.0% → 67.5%`); `beir_scifact` `0.629 → 0.838` at Tier C (`0.837` at Tier D, `93.8%–94.1%` Recall@10).
- **Long-horizon memory follows the same curve:** `longmemeval` `0.727 → 0.880` (`91.9%–94.4%` session recall@5, `100%` abstention accuracy) via multi-window excerpting + fair token packing.
- **Dense vectors unlock cross-lingual and paraphrase recall:** `crosslingual_semantic` leaps `0.389 → 0.902` at Tier C and reaches **`0.914`** at Tier D (`100% Recall@5`, `88.3% MRR@10`).
- **Tier D builds a typed, quote-verified graph:** `graphrag_governance` reaches **`0.934`** (`100%` theme coverage, `90%` alias resolution, `64.7%` community summary quality) over `8,612` entities (`6,944` typed), `9,855` relations (`5,437` typed), `7,753` quote-verified beliefs and `115` community summaries — still with `0` forbidden hits.

Per-suite sub-metrics, ingest costs and the frozen-slice hashes are in
[`evals/tier-ladder/results/tier-comparison.md`](evals/tier-ladder/results/tier-comparison.md); the
normative tier contract, the 24-variable budget and the 3-phase parallel pipeline are in
[`docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md),
and the nine retrieval/indexing levers, the additive Wave 27 index schema and the provenance rules
those indices inherit are in
[`docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`](docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md).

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
bun run test:conformance   # deterministic 40/40, no API key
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
[documents → graph → API keys](#the-operator-flow-documents--graph--keys).

The same binary drains compilation work, ingests repositories and watches folders:

```bash
cortex worker --scope team_platform --concurrency 2          # Tier 2, CORTEX_BUILDER_*
cortex ingest-git ../my-repo --scope team_platform --work-orders
cortex watch-dir ./notes --scope team_docs --once
cortex approve blf_01H --curator-id human:curator            # off-agent promotion
```

`cortex worker` needs `CORTEX_BUILDER_*` and stops with an actionable message when unset;
`ingest-git` and `watch-dir` need no key at all. With no model endpoint configured, the
engine stays at Tier 0 and opens zero sockets.

### Connect a harness

Cortex speaks MCP `2026-07-28` stateless Streamable HTTP, plus stdio and `2025-06-18` / `2025-11-25` fallback.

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

## The operator flow: documents → graph → keys

`/ui` is the whole onboarding surface, in the order knowledge actually arrives.

1. **Documents & Sources** — upload files or a folder, then browse, search and
   delete what has been ingested, or connect one or more GitHub repositories
   (branch, glob filters, optional PAT, manual sync and periodic auto-sync).
   This is the default landing view: no evidence, no graph.
2. **Graph** — a snappy *core subgraph* of the highest-degree connected entities
   with their real weighted edges. "Connected only" is on by default, a
   `50 / 100 / 200 / 350` node selector keeps it responsive, entity search is
   instant, clicking a node expands its neighborhood (including cross-edges to
   nodes already on the canvas), and the inspector shows connections and the
   documents behind each entity. Promotion itself is uncapped: every clean
   entity and relation is kept, the explorer just loads it lazily.
3. **API Keys** — mint least-privilege keys for agents, apps and MCP servers,
   with the ready-to-paste snippet beside each one. The full secret is shown
   once; only its SHA-256 hash and a display prefix are stored.

| Prefix | Role | Grants |
|---|---|---|
| `cortex_ro_` | read | recall, graph, documents, evidence read, MCP read tools |
| `cortex_in_` | ingest | all of `read` + record, batch and dir ingest, GitHub sync |
| `cortex_rw_` | write | all of `ingest` + assert, forget, work orders, watches, scopes |
| `cortex_ad_` | admin | all of `write` + key CRUD, curator approvals, GitHub connection CRUD |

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

## Monorepo map

```
cortex-app/
├── packages/
│   ├── core/                  # @mocaos/cortex-core — engine, WriteGateway, SQLite, bit-vector index, PPR, TMS, sync
│   ├── mcp/                   # @mocaos/cortex-mcp — the 8 tools, stdio + stateless HTTP
│   ├── sdk/                   # @mocaos/cortex-client — typed client over HTTP or embedded
│   ├── cli/                   # @mocaos/cortex-cli — init, serve (+/ui), showcase, approve, worker, ingest-git, watch-dir
│   ├── worker/                # @mocaos/cortex-worker — headless agent-as-compiler over any OpenAI-compatible endpoint
│   ├── feeders/               # @mocaos/cortex-feeders — Git + folder delta ingest with dedupe and retractions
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
│   ├── docs/                  # Zudoku 0.94.1 documentation site (25 pages, OpenAPI 3.1, docs validator)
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
│   ├── conformance/           # The public 40/40 conformance suite
│   ├── benchmarks/            # The 6-Pillar public benchmark suite + waves ledger and convergence report
│   ├── tier-ladder/           # 4-tier RAG & KG ladder benchmark (Tiers A → D across 5 suites)
│   ├── live-benchmark/        # 60-query bilingual EN+DE 3-arm institutional benchmark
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
| **Hindsight** (MIT) | Fast four-arm recall, RRF fusion, consolidated observations with proof counts, excellent self-reported benchmarks | No signed derivation DAG, no off-agent acceptance policy, no deletion cascade across replicas. *Ours:* offline audit-chain verification and the 13-step deletion test |
| **Cognee** (Apache-2.0) | Broad ingestion pipelines, keyless local models, graph + vector in one API | LLM extraction sits in the write path, so cost and non-determinism scale with the corpus. *Ours:* deterministic verifier, zero mandatory LLM, identical output for identical input |
| **Cloudflare Agent Memory** | Managed, global, four memory types, tidy supersede/accumulate semantics | Private beta, hosted runtime, no portable audit proof. *Ours:* one local file, works offline, verifiable by a third party with no account |
| **Zep / Graphiti** (Apache-2.0 core) | The reference bi-temporal model; point-in-time queries as a first-class product | Single-team orientation; acceptance and Sybil resistance are not the center. *Ours:* same temporal discipline plus six-state standing, distinct-principal thresholds, tombstone propagation |
| **Mem0** (Apache-2.0) | Extremely easy to adopt; huge ecosystem | OSS lost graph memory in v3; no temporal validity model; no acceptance semantics. *Ours:* graph + validity + signed provenance in the OSS core |

We are not claiming better recall scores. Vendor benchmarks are vendor-run; we compete on **accountability surfaces that can be tested**:

- **13-step deletion test** — evidence, belief, summary, vector, entity link, relation, FTS row, replica copy, audit entry, tombstone, rebuild, restart, reimport.
- **20 acceptance tests** — each with a mandatory positive-control pair, so a policy that rejects everything cannot pass by accident.
- **Deterministic 40/40** — the public suite runs the deletion, acceptance and poison matrices plus rebuild and convergence checks, with no API key and no network.
- **Poison containment** — summary laundering, tool echo, corroboration laundering, and re-extraction resurrection all attempt to reach `accepted`; none do.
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

Answers stream over SSE and carry inline citations; clicking one opens the verbatim evidence
with `QUOTE VERIFIED ✓` and its `why()` lineage; contested claims show both quotes in one panel
and never pick a winner; and `forget()` returns a receipt showing `cryptoShredded ✓`, the
tombstone id, surviving independent ids and the signed `auditHash`, after which the follow-up
question honestly returns `nothing_known`. Zero-key local mode is the default; set three
`CORTEX_CHAT_*` variables and the same frames come from a live Pi SDK session instead. Fork
`src/seed.ts` for your corpus, `src/ui/styles.ts` for your tokens, `src/pi-bridge.ts` for your
model path. The `/mcp` route on the same port is the real `@mocaos/cortex-mcp` server, so the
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
bun run test:conformance   # deterministic 40/40, no API key, no network
bun run bench              # conformance latency and footprint numbers on your machine
bun run evals/benchmarks/src/runner.ts --split both   # re-run the 6-pillar benchmark
bun run evals/tier-ladder/src/run.ts --scale quick --mock   # hermetic 4-tier ladder
```

Set `CORTEX_BENCH_*` variables and add `--live` to reproduce the 4-model neural stack; the
values are read from the environment and never printed or persisted in the ledger.

The engine targets sub-5 ms signed evidence writes, well under 30 ms p95 recall at 10k rows
and sub-50 ms p95 at 100k–1M rows, and write-to-readable lag under 10 ms on laptop-class
CPUs. `bun run bench` prints the real numbers for your hardware, including when they miss.
The conformance report is written to `evals/conformance/results/conformance-report.md`
(git-committed), so a diff in that file is a change in what the suite claims.

## Status

`2.0.0-alpha.1`. The core engine, the optional model ladder (ONNX, worker, `/v1/decisions`, rerank, multimodal VL), the MCP surface, the `/ui` inspector and curator workbench, the `cortex showcase` seed, the Git/folder feeders, the format parsers, the replication transports and Postgres hub adapter, the native Rust `cortexd` scaffold, the five flagship harness adapters (Pi, Hermes, OpenClaw, OpenCode, Claude Code), the forkable `demos/cortex-chat` frontend, the vibecoded ADR tracker, the multimodal VL demo, the 40/40 conformance suite, the 6-pillar benchmark suite with its waves ledger, the Zudoku docs site, the skills portal and the specifications are all in this tree. `evals/live-benchmark` adds the reproducible bilingual EN+DE three-arm comparison. Hub mode, replica sync across machines, and the optional native core are staged behind the roadmap in [docs/v2/08-ROADMAP-AND-BENCHMARKS.md](docs/v2/08-ROADMAP-AND-BENCHMARKS.md). Pin a commit; APIs may move between alphas.

## License and attribution

Apache-2.0. See [LICENSE](LICENSE).

Cortex is built and maintained by **MOCA**. The v2 engine, specifications, conformance suite and this README are original work; the public safety-net ideas we build on (HippoRAG-2 Personalized PageRank, Reciprocal Rank Fusion, bi-temporal validity, Rogan-Gladen prevalence correction) are cited at their point of use in `docs/v2/`.
