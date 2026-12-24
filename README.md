<div align="center">

![Cortex — the organizational memory layer for AI agents](apps/docs/public/banner.jpg)

# Cortex

**The organizational memory layer for AI agents.**

An accountable, living knowledge graph that any agent, in any framework, can read,
write, and reason over. Self-hosted, one SQLite file you own, no telemetry, eight tools over MCP.

![TypeScript](https://img.shields.io/badge/TypeScript-Bun%20%2F%20Node%2022%2B-3178C6)
![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB)
![Storage](https://img.shields.io/badge/Storage-embedded%20SQLite%20%2B%20FTS5-003B57)
![Conformance](https://img.shields.io/badge/conformance-41%2F41-brightgreen)
![License](https://img.shields.io/badge/License-Apache--2.0-D22128)

[Docs](https://docs.cortex.eco) · [Quickstart](#quickstart) · [Tiers](#one-agent-its-own-stack-tier-a-to-d) · [Benchmarks](#the-benchmarks) · [Concepts](https://docs.cortex.eco/concepts/provenance-graph) · [API](https://docs.cortex.eco/api) · [Skills](https://cortexskills.org)

</div>

---

## Your agents know the internet. They do not know your institution.

Intelligence is now a commodity. Frontier models converge on the same weights, the same
tool calls, the same context window. Everyone rents the same capabilities. The model is no
longer the advantage. The real moat is what an organization has actually learned.

Most agents suffer from agent amnesia. They start every session at zero, re-reading the
same files and re-deriving the same facts that a previous session already proved. Add more
agents and the amnesia scales with them. They know the world, but they do not know your
institution. MOCA lived this with its own archive, watching context vanish every time a
session ended or a model swapped.

Losing that learned knowledge is the most expensive thing an AI-native team does. The
difference between a useful agent and a dangerous one is not the size of the model, but what
it remembers about your world. This is why Cortex exists.

## Point your agent at cortexskills.org. It installs its own memory.

Cortex is the memory layer for AI agents: a living, accountable knowledge graph that any
agent, in any framework, can read, write, and reason over.

Installing Cortex is delegation, not configuration. You do not set up the system yourself;
your agent does. Point Hermes, Claude Code, OpenCode, OpenClaw, Pi, or any tool that reads
skills at https://cortexskills.org. The agent reads the skill, installs Cortex, asks
`/health` what the machine can do, and configures itself to the best tier it can actually
reach.

Then the agent stops starting every session at zero. It writes what it learns into memory,
recalls it next session, and cites the evidence behind every answer instead of guessing.
Its knowledge persists across model swaps and harness changes, in a file you own.

An agent that remembers is an agent that improves. A forgetful assistant becomes a reliable
partner the longer it works for you.

<div align="center">
<img src="apps/docs/public/threads/tweet8.jpg" alt="Cortex v2 Tier A sealed local SQLite core running offline at 42.9 ms p50 across 8 MCP tools, REST, CLI, and TS/Python SDKs for Claude Code, OpenCode, Hermes, Pi, and OpenClaw" width="100%">
<sub><b>One sealed local core, every agent harness.</b> Keyless Tier A runs offline at 42.9 ms p50 with zero outbound sockets over 8 MCP tools, REST, CLI, and TypeScript/Python SDKs.</sub>
</div>

## Quickstart

Prefer to run it yourself? Two commands:

```bash
npx @mocaos/cortex init      # ~/.cortex/cortex.db + a principal keypair
npx @mocaos/cortex serve     # MCP + HTTP + /ui on http://127.0.0.1:8787
```

`init` resolves `$HOME/.cortex` by default, so every project in that home shares
one store and principal; it prints the resolved data directory, database path and
scope. For an isolated project or disposable walkthrough, pass `--dir <path>` (or
set `CORTEX_DATA_DIR`). `--db <path>` (or `CORTEX_DB`) overrides only the SQLite
file; otherwise the database is `<dataDir>/cortex.db`. See the
[quickstart](https://docs.cortex.eco/quickstart) for the isolated walkthrough,
which runs in a subshell with a fresh `mktemp -d` directory and clears inherited
Cortex routing/key variables.

```bash
npx @mocaos/cortex install all   # wire Pi · OpenCode · Claude Code · Hermes · OpenClaw
pip install mocaos-cortex        # zero-dependency Python client
```

```bash
bun run showcase    # seeded swarm + a curator token, no corpus to assemble
bun run demo:chat   # forkable chat UI: citations, why(), cryptographic forget()
```

Wire any MCP client by hand:

```json
{ "mcpServers": { "cortex": { "url": "http://127.0.0.1:8787/mcp" } } }
```

Open `http://127.0.0.1:8787/ui` for the Graph Explorer and Curator Workbench — one
self-contained HTML document, no build step, no second process. Requires
[Bun](https://bun.sh) 1.4+ or Node 22+; Python 3.11+ only for the Python suites.

## A memory is only as good as what it can prove.

Trust in an agent is usually blind hope. You hope it did not invent the source, or quietly
overwrite a correction. Cortex replaces the hope with a chain you can check. Every belief
traces back to immutable evidence, signed so the origin cannot be laundered or lost. When
two sources disagree, the contradiction stays visible instead of erasing the older fact.

The same discipline governs how information leaves. Ask Cortex to forget a source and the
deletion cascades: every derived summary, vector, and synced copy goes with it. A signed
tombstone remains, a durable marker that stops the same data from being re-ingested, and
the audit chain still verifies offline. When the graph is silent, Cortex answers
`nothing_known` with a reason instead of guessing.

Memory becomes a ledger of evidence rather than a pool of probabilities. Trust becomes a
property you can verify, not a promise you accept.

> The claims are tested, not asserted: 41/41 conformance checks plus 41/41 positive
> controls, 13-step deletion, poison containment, rebuild equality, offline audit
> verification. Re-run it yourself in one command.

<div align="center">
<img src="apps/docs/public/threads/tweet4.jpg" alt="Cortex v2 provenance and cascading forget() flow from signed evidence through beliefs to derived summaries, vectors, and synced replicas" width="100%">
<sub><b>Signed provenance &amp; cascading erasure.</b> Every belief traces to Ed25519-signed evidence with bi-temporal dates; a correction or <code>forget()</code> cascades deterministically through summaries, vectors, and synced replicas with a value-keyed tombstone.</sub>
</div>

## What you get

```
  Documents, code, conversations        Cortex engine                 Your agents
  ─────────────────────────────         ─────────────                 ───────────
  13 connectors · Git · folders   ──▶   Evidence (signed)   ──▶   MCP · HTTP · SDK · CLI
  parsers · importers             ──▶   Typed graph         ──▶   Pi · OpenCode · Claude Code
                                        Beliefs (standing)         Hermes · LangGraph · CrewAI
                                        Hybrid recall              Vercel AI SDK · Pydantic AI
```

One engine, one write path, one retrieval path. Apps are yours: there is no app host to
adopt, because your coding agent is the app host.

<div align="center">
<img src="docs/assets/cortex-graph-ui.png" alt="Cortex interactive knowledge graph with bi-temporal entity timeline" width="100%">
<sub><b>Interactive knowledge graph &amp; bi-temporal entity timeline.</b> Typed entities, weighted relations, and the full history of how a belief changed — served from <code>/ui</code>.</sub>
</div>

<div align="center">
<img src="docs/assets/cortex-documents-sources.png" alt="Cortex documents library with instant upload and 13 live connectors" width="100%">
<sub><b>Documents &amp; sources.</b> Drop files, sync a repo, or connect one of 13 live connectors — each one reconciled on a cursor, each deletion retracted.</sub>
</div>

<div align="center">
<img src="docs/assets/cortex-chat-citations.png" alt="Grounded chat answer with clickable inline citations and source highlighting" width="100%">
<sub><b>Grounded chat.</b> Every sentence carries a clickable citation; every citation opens the verbatim evidence at the quoted span.</sub>
</div>

## One agent, its own stack: Tier A to D

Start offline. Grow when you need to.

Cortex scales without a migration. You begin with **Tier A**: completely offline, keyless,
a deterministic embedder and signed evidence, useful in seconds with no external
dependencies. Add a reranker for precision (**Tier B**). Add neural embeddings so search
understands meaning, not just words (**Tier C**). Add a generative model that reads your
documents and builds a typed knowledge graph — entities, relations, quote-verified beliefs,
community summaries (**Tier D**).

The tiers are additive: same engine, same schema, same stored data at every step. Upgrading
is an environment edit, never a re-index; turning a tier off costs nothing. An agent can
detect what the machine can reach and pick its own tier, from a local utility on a laptop
to an institutional knowledge graph on a server.

<div align="center">
<img src="apps/docs/public/threads/tweet3.jpg" alt="Architecture shift from Cortex v1 to v2: 5 containers (~9 GB) to 1 process (<60 MB), 26.9 min to 1.96 min enrichment (13.8x), 55.0% on v1 to 95.0% institutional pass rate on v2, and 41/41 offline conformance" width="100%">
<sub><b>One SQLite file, four additive tiers.</b> From a 5-container Neo4j stack (~9 GB) to one embedded SQLite process (&lt;60 MB) with 13.8× faster enrichment.</sub>
</div>

### The benchmarks

<!-- BENCHMARK_TABLE -->

| Tier | What turns on | Keys | Composite (5-core) | All-suite | Query p50 / p95 |
|---|---|---|---|---|---|
| **A** Basic | Deterministic embedder + CPU reranker | none | **72.71** | 67.59 | 61.2 / 387.5 ms |
| **B** Improved | + GPU reranker | 1 endpoint | **75.37** | 69.97 | 878.0 / 2348.5 ms |
| **C** Embeddings | + neural embeddings (`/v1/reembed`) | 1 endpoint | **88.66** | 80.54 | 676.0 / 1636.0 ms |
| **D** Full stack | + 32× parallel typed KG, beliefs, communities (`/v1/enrich`) | 1 endpoint | **93.29** | 88.63 | 1726.4 / 10501.9 ms |

Measured in one clean uninterrupted run with disk cache off (`--scale standard --cache-off`) on
seven frozen suites — 1,776 documents, 280 queries, 0 forbidden hits, 0 provider errors in every
tier. The ladder is strictly monotonic (all-suite composite **67.59 → 69.97 → 80.54 → 88.63**;
multi-hop & synthesis block **D 82.62 vs C 67.22, +15.40 pp / 1.229×**; paired D vs C across
all 280 queries: **101 wins / 14 losses / 165 ties, `p < 0.0001`, 95% CI `[+6.31, +10.73 pp]`**).
Tier D enriches 1,776 chunks (`1,762` enriched + `13` low-signal stubs, `1` failed, `0` dropped
quotes) into **8,924 quote-verified beliefs, 5,879 typed relations, 8,616 typed entities,
12,492 evidence links and 136 community summaries**, using **529 rerank calls** and 1,691 LLM
extraction/community calls. Tier D adds **+20.58 points** over keyless Tier A. Per-suite at
Tier D: MuSiQue/2Wiki **0.939** (`90.0%` All-Support@5, 4-hop **0.994**), BEIR SciFact **0.920**,
LongMemEval **0.911**, cross-lingual **0.926** (`100%` Recall@5), GraphRAG governance **0.969**
(`95.0%` alias resolution, `58.3%` community-summary quality), cross-doc synthesis **0.876**
(`91.0%` theme coverage), hidden bridge **0.664** (`+30.2 pp` vs C; 3-hop **0.735**, 4-hop
**0.557** / `31.3%` All-Support@5). On BEIR SciFact `standard` (477 docs / 60 queries), Tier D
scores **92.0%** nDCG@10 against frozen v1's best **82.80%** (**+9.2 pts**, 98.3% Recall@10,
90.4% MRR@10). Tier D latency is printed as the receipt: overall p50 `1726.4` ms / p95 `10501.9` ms
(shared GPU host), with the routed-fast path at `454.6` ms p50 versus a matched Tier C `439.4` ms
(**`1.035×`** — near-zero graph overhead on single-hop queries) for a `59.6%` escalation rate, and
keyless Tier A running at **`61.2` ms p50 / `387.5` ms p95**. Method and per-suite breakdowns:
[`tier-comparison.md`](evals/tier-ladder/results/tier-comparison.md),
[`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md).

#### Reproducibility, external benchmarks & known limitations

Every number above is a machine-verifiable receipt with a commit, model ids, split hashes and
intervals — never a blended headline. The suites are reported in two separate classes:

- **External slices:** `musique_2wiki`, `beir_scifact`, `longmemeval` — frozen upstream slices
  (public datasets are pretraining-contaminated, so only paired within-system deltas are
  interpretable). Full-protocol adapters live in
  [`evals/external-bench/`](evals/external-bench/).
- **Cortex-authored suites:** `crosslingual_semantic`, `graphrag_governance`,
  `multihop_hidden_bridge`, `crossdoc_synthesis` — authored cross-lingual, GraphRAG-governance
  and multi-hop/synthesis separation suites, labelled as such wherever they appear.

Reproduce and audit the claims yourself: the Dec 11 vs Dec 17 paired reconciliation and causal
forensics are in
[`reconciliation-2026-12-11-vs-17.md`](evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.md);
the profile-driven, leak-scanning reproduction runner in
[`evals/credibility/README.md`](evals/credibility/README.md); the offline independent
submission kit in [`evals/reproduce/README.md`](evals/reproduce/README.md); and the 10k / 60k /
250k synthetic self-hosting laboratory in
[`evals/ops-scale-bench/README.md`](evals/ops-scale-bench/README.md). The public benchmark
center lives at [docs.cortex.eco/benchmarks/overview](https://docs.cortex.eco/benchmarks/overview),
with the full honesty ledger at
[docs.cortex.eco/benchmarks/known-limitations](https://docs.cortex.eco/benchmarks/known-limitations).

**Known limitations (read before citing any number):**

- `multihop_hidden_bridge` is not solved: Tier D reaches **0.664**, and the hardest 4-hop slice
  drops to **0.557** (`31.3%` AllSupport@5).
- The cross-lingual drop from **0.975 → 0.926** on Tier D is a proven query-time regression traced
  to `shouldPreserveBalancedPprWeight()`, not noise or abstention; Recall@5 stayed at 100%.
- Tier D query latency has a heavy escalated tail: p95 **10.50 s** (`10,501.9` ms) at a 59.6%
  escalation rate, with the routed-fast path at `454.6` ms p50 (`1.035×` matched Tier C).
- Tier 0 hard-negative abstention is honestly weak: `plausible_unsupported_premise` false answers
  **100%** and `near_homonym_entity` **77.8%** on the held-out test split.
- The first **canonical third-party live reproduction** is still pending — **0** canonical live
  reproductions have been verified so far (1 independent zero-key `smoke` submission is archived in
  the [independent reproductions ledger](https://docs.cortex.eco/benchmarks/independent-reproductions));
  the call for the first live reproduction is open.

Shipped alongside the evidence work: the unified job history on `GET /v1/jobs` and
`GET /v1/jobs/{id}`, bounded cold-start warm-up via `cortex serve --warmup` and
`GET /v1/warmup/status`, hot `VACUUM INTO` snapshots through `cortex backup` / `cortex restore`,
the Hermes adapter's **4th Vision light** with a **list-typed `plugin.yaml`** `capabilities`, and
real ONNX pair reranking (`onnx:hs-rerank-1` / `onnx:ms-marco-minilm`) with honest
degraded-fallback reporting on `/health`.

<div align="center">
<img src="apps/docs/public/threads/tweet6.jpg" alt="Strictly monotonic Cortex v2 standard 7-suite ladder from Tier A 72.71 to Tier D 93.29 with 41/41 offline conformance checks plus 41/41 positive controls, 0 forbidden hits, and 0 provider errors" width="100%">
<sub><b>Standard 7-suite ladder &amp; offline verification.</b> Monotonic progression from Tier A (72.71) to Tier D (93.29 5-core / 88.63 all-suite) with 41/41 conformance checks + 41/41 positive controls, 0 forbidden hits, and 0 provider errors.</sub>
</div>

#### Cortex v1 → v2

Measured against frozen Cortex v1 (`ced8620`) on the exact same embedding, rerank, and graph models — full tables, split hashes, and caveats live in [`evals/v1-comparison/README.md`](evals/v1-comparison/README.md) and [v1 vs v2](https://docs.cortex.eco/v1-vs-v2).

<div align="center">
<img src="apps/docs/public/threads/tweet2.jpg" alt="Six-suite quick retrieval composite on identical models: v1 context 53.15, v2 Tier A 75.56, v1 search 79.81, v2 Tier B 80.59, v2 Tier C 86.19, v2 Tier D 89.43" width="100%">
<sub><b>Six-suite quick composite on identical models.</b> Tier D scores 89.43 vs v1's 79.81 search arm (+9.62) and 53.15 product path (+36.28).</sub>
</div>

<div align="center">
<img src="apps/docs/public/threads/tweet7.jpg" alt="60-query standard BEIR SciFact closure on 477 identical documents and identical models: v1 search 82.80 vs v2 Tier C 86.34 and Tier D 92.15 (+9.35, 98.3% Recall@10)" width="100%">
<sub><b>BEIR SciFact standard closure (60 queries / 477 docs).</b> Tier D reaches 92.15 nDCG@10 vs frozen v1's 82.80 (+9.35, 98.3% Recall@10).</sub>
</div>

<div align="center">
<img src="apps/docs/public/threads/tweet5.jpg" alt="60-query bilingual institutional pass rate: naive 48.3%, v1 search 55.0%, v2 Tier 0 keyless 81.7%, v2 full stack 95.0%, with contradictions 0/10 to 10/10, poisoning 0/10 to 10/10 keyless / 9/10 full stack, and correct abstentions 0/5 to 5/5 at both Tier 0 and Arm C" width="100%">
<sub><b>60-query bilingual institutional benchmark (EN + DE).</b> Pass rate moves from 55.0% on v1 to 95.0% on v2 (81.7% keyless; 57/60, MRR@5 0.732, NDCG@5 0.894, paired Tier 0 → Full verdict <code>improved</code>), with contradictions 0/10 → 10/10, poisoning 0/10 → 10/10 keyless / 9/10 full-stack, and correct abstentions 0/5 → 5/5 on both Tier 0 and the full four-model stack.</sub>
</div>

## Ecosystem

| Layer | What ships |
|---|---|
| **Ingest** | 13 zero-dependency connectors, native **GitHub · GitLab · Gitea** sync, folder deltas, zero-dep parsers (PDF, DOCX/PPTX/EPUB, HTML, CSV, JSON/YAML) and COGX / Mem0 / Letta / OpenClaw / OKF importers. An unused plugin costs 0 bytes of RAM. |
| **Interface** | MCP `2026-07-28` over streamable HTTP and stdio, eight tools, HTTP `/v1/*`, CLI, TypeScript SDK (`@mocaos/cortex-client`) and a zero-dependency Python SDK (`pip install mocaos-cortex`). |
| **Harnesses** | Pi · OpenCode · Claude Code · Hermes · OpenClaw — one idempotent `cortex install`, or hand-wired `mcp.json`. |
| **Frameworks** | LangGraph `BaseStore` · CrewAI memory · Pydantic AI toolsets · Vercel AI SDK tools · OpenAI Agents · LiteLLM callbacks. No framework import required in any bridge. |
| **Skills** | [`cortexskills.org`](https://cortexskills.org) — installable skills that teach an agent to wire, query and build on Cortex (`npx skills add https://cortexskills.org/cortex`). |

<sub><b>Connectors:</b> Paperless-ngx · Notion · Slack · Linear · S3/R2 · WebDAV · Nextcloud · Dropbox · Google Drive · OneDrive · SharePoint · YouTube · Web crawl.</sub>

## The flywheel

```
  ingest → deeper graph → better recall → agents trust it more → more ingest
```

Memory compounds. Every document adds evidence; every belief adds structure;
every correction removes a wrong answer from every future session. A single
developer's assistant becomes a team's assistant becomes an institution's.

## Verify it yourself

```bash
bun run typecheck
bun run test:ts
bun run test:py
bun run test:conformance   # 41/41 plus 41/41 positive controls — keyless, offline
bun run bench              # latency and footprint on your hardware
```

Every number here comes from a runner in the tree: `evals/benchmarks` (6-pillar,
830 frozen queries), `evals/tier-ladder` (A → D), `evals/e2e` (8-pillar journey),
`evals/hermes-onboarding`, `evals/live-benchmark` and `evals/competitor-comparison`.

## Docs

[Introduction](https://docs.cortex.eco/introduction) ·
[Quickstart](https://docs.cortex.eco/quickstart) ·
[Installation](https://docs.cortex.eco/installation) ·
[Harness wiring](https://docs.cortex.eco/harness-wiring) ·
[Record model](https://docs.cortex.eco/concepts/record-model) ·
[Retrieval](https://docs.cortex.eco/concepts/retrieval) ·
[Approval & standing](https://docs.cortex.eco/concepts/approval-and-standing) ·
[Security & erasure](https://docs.cortex.eco/concepts/security-and-erasure) ·
[MCP server](https://docs.cortex.eco/guides/mcp-server) ·
[Models & tiers](https://docs.cortex.eco/guides/models-and-tiers) ·
[Deployment](https://docs.cortex.eco/guides/deployment) ·
[API reference](https://docs.cortex.eco/api)

Upgrading from v1? See the [v1 → v2 guide](https://docs.cortex.eco/v1-vs-v2).

## Built by MOCA

MOCA is a digital art museum and technology lab. Years of caring for a collection taught us
that the thing worth preserving is not just the objects, but the truth around them: the
decisions, the corrections, and the reasons. Cortex is the memory infrastructure we built
for our own archive. We have released it as Apache-2.0 and self-hosted so any person or team
can maintain their own version of that truth. If your agents should know what your
institution knows, give them somewhere to remember it.

Apache-2.0. See [LICENSE](LICENSE). Built and maintained by **MOCA**, a digital art museum × technology lab. Follow [@museumofcrypto](https://x.com/museumofcrypto).

**[Read the docs](https://docs.cortex.eco) · [Install a skill](https://cortexskills.org) · [Wire your harness](https://docs.cortex.eco/harness-wiring)**
