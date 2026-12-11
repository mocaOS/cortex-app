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

[Docs](https://docs.cortex.eco) · [Quickstart](#quickstart) · [Tiers](#one-agent-its-own-stack-tier-a-to-d) · [Concepts](https://docs.cortex.eco/concepts/provenance-graph) · [API](https://docs.cortex.eco/api) · [Skills](https://cortexskills.org)

</div>

---

## 1. Intelligence is everywhere

Frontier models are converging. Reasoning is becoming rented, cheap and interchangeable.

Every team now has the same weights, the same tool calls, the same context window.
The model stopped being the advantage.

## 2. Memory is the moat

What an organization actually owns is what it has learned: the decisions, the
corrections, the reasons behind them.

That memory has to survive a session ending, a model being swapped, and the
person who knew why leaving the company. Losing it is the most expensive thing
an AI-native organization does.

Four properties make a memory worth keeping:

- **Continuity.** Knowledge persists across sessions, models and people, in a file
  the organization controls.
- **Reasoning.** Retrieval finds. Cortex reasons. Multi-hop paths through a typed
  graph, validity dates on every edge, honest abstention when the graph is silent.
- **Neutrality.** One graph. Every agent. Every framework. Nothing is locked to a
  vendor, a harness or an app host.
- **Compounding.** Every document, commit and conversation makes the next answer
  better, not just longer.

## 3. Your organization knows more than its agents do

Agents start every session at zero. The context that mattered yesterday is gone,
the handoff drops it, and the tenth agent re-derives what the first one already
proved. Add more agents and the amnesia scales with them.

Cortex fixes this at the layer the organization controls: agents write what they
learn, the graph keeps it, the next agent inherits it.

## 4. Memory over model

A memory layer is only as valuable as the trust you can place in it. Cortex earns
that in four places:

- **Every belief traces to signed, immutable evidence.** SHA-256 content hash plus
  an Ed25519 signature over canonical JSON. `recorded_by` and `asserted_by` are
  kept distinct, so an agent cannot launder origin.
- **Standing is earned, not guessed.** Six states — `proposed`, `corroborated`,
  `accepted`, `contested`, `superseded`, `retracted` — with per-scope policy.
  Team scope needs two distinct principals or two distinct evidence roots; five
  agents under one human count as one. Org promotion is off-agent, bound to the
  belief's payload hash.
- **Time is explicit.** Bi-temporal validity separates when a fact was true from
  when it was recorded, so point-in-time reads and entity timelines answer
  "what did we believe in March?" instead of quietly overwriting it.
- **Correction cascades, erasure is cryptographic.** `forget()` withdraws first,
  rebuilds from surviving support, then republishes; summaries that lose a premise
  are withdrawn. Value-keyed tombstones stop look-alike re-ingestion, and AES-256-GCM
  key destruction leaves the signed audit chain verifiable while the plaintext is gone.

A model may propose. Only the write gateway promotes. With no endpoint configured,
Cortex runs zero models and opens zero sockets.

> The claims are tested, not asserted: 41/41 conformance, 13-step deletion,
> 20 acceptance tests with positive controls, poison containment, rebuild equality,
> offline audit verification. Re-run it yourself in one command.

## 5. Documents → Graph → Query → Apps

```
  Documents, code, conversations        Cortex engine                 Your agents
  ─────────────────────────────         ─────────────                 ───────────
  13 connectors · Git · folders   ──▶   Evidence (signed)   ──▶   MCP · HTTP · SDK · CLI
  parsers · importers             ──▶   Typed graph         ──▶   Pi · OpenCode · Claude Code
                                        Beliefs (standing)         Hermes · LangGraph · CrewAI
                                        Hybrid recall              Vercel AI SDK · Pydantic AI
```

One engine, one write path, one retrieval path. Apps are yours: there is no app
host to adopt, because your coding agent is the app host.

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

## 6. Ecosystem

| Layer | What ships |
|---|---|
| **Ingest** | 13 zero-dependency connectors, native **GitHub · GitLab · Gitea** sync, folder deltas, zero-dep parsers (PDF, DOCX/PPTX/EPUB, HTML, CSV, JSON/YAML) and COGX / Mem0 / Letta / OpenClaw / OKF importers. An unused plugin costs 0 bytes of RAM. |
| **Interface** | MCP `2026-07-28` over streamable HTTP and stdio, eight tools, HTTP `/v1/*`, CLI, TypeScript SDK (`@mocaos/cortex-client`) and a zero-dependency Python SDK (`pip install mocaos-cortex`). |
| **Harnesses** | Pi · OpenCode · Claude Code · Hermes · OpenClaw — one idempotent `cortex install`, or hand-wired `mcp.json`. |
| **Frameworks** | LangGraph `BaseStore` · CrewAI memory · Pydantic AI toolsets · Vercel AI SDK tools · OpenAI Agents · LiteLLM callbacks. No framework import required in any bridge. |
| **Skills** | [`cortexskills.org`](https://cortexskills.org) — installable skills that teach an agent to wire, query and build on Cortex (`npx skills add https://cortexskills.org/cortex`). |

<sub><b>Connectors:</b> Paperless-ngx · Notion · Slack · Linear · S3/R2 · WebDAV · Nextcloud · Dropbox · Google Drive · OneDrive · SharePoint · YouTube · Web crawl.</sub>

## 7. The flywheel

```
  ingest → deeper graph → better recall → agents trust it more → more ingest
```

Memory compounds. Every document adds evidence; every belief adds structure;
every correction removes a wrong answer from every future session. A single
developer's assistant becomes a team's assistant becomes an institution's.

## Quickstart

```bash
npx @mocaos/cortex init      # ./.cortex/cortex.db + a principal keypair
npx @mocaos/cortex serve     # MCP + HTTP + /ui on http://127.0.0.1:8787
```

```bash
pip install mocaos-cortex    # zero-dependency Python client
npx @mocaos/cortex install all   # wire Pi · OpenCode · Claude Code · Hermes · OpenClaw
```

Wire any MCP client by hand:

```json
{ "mcpServers": { "cortex": { "url": "http://127.0.0.1:8787/mcp" } } }
```

Open `http://127.0.0.1:8787/ui` for the Graph Explorer and Curator Workbench — one
self-contained HTML document, no build step, no second process. Requires
[Bun](https://bun.sh) 1.4+ or Node 22+; Python 3.11+ only for the Python suites.

```bash
bun run showcase    # seeded swarm + a curator token, no corpus to assemble
bun run demo:chat   # forkable chat UI: citations, why(), crypto-shred forget()
```

## One agent, its own stack: Tier A to D

An agent does not need a prompt to use Cortex well. Point it at the daemon and it
configures itself:

1. `GET /health` reports which capabilities are live — rerank, embeddings, LLM
   roles — and which keys are absent.
2. The skill at `cortexskills.org/mcp/SKILL.md` teaches the eight tools, the
   write discipline and the governance rules.
3. The agent weaves the best stack it can actually reach, and says which tier it
   landed on.

**Tier A** is firmware, not a demo: deterministic multilingual embedder, CPU
reranker, five recall arms, signed evidence — zero keys, zero network, useful in
ten seconds. Add one OpenAI-compatible endpoint and the same agent turns on
**Tier B** (GPU rerank) and then **Tier C** (2048-d neural and multimodal
embeddings, with `/v1/reembed` backfill). Point it at a generative model and it
unlocks **Tier D**: parallel typed entity/relation extraction, quote-verified
beliefs, semantic relations and community summaries, with per-document coverage
badges in `/ui` so gaps are visible instead of assumed.

Same engine, same schema, same stored data at every tier. Upgrading is an
environment edit, never a re-index; leaving a tier off costs nothing.

<!-- BENCHMARK_TABLE -->

| Tier | What turns on | Keys | Composite (5-core) | All-suite | Query p50 / p95 |
|---|---|---|---|---|---|
| **A** Basic | Deterministic embedder + CPU reranker | none | **72.62** | 67.53 | 65.5 / 491.3 ms |
| **B** Improved | + GPU reranker | 1 endpoint | **76.59** | 70.26 | 863.4 / 2210.1 ms |
| **C** Embeddings | + neural embeddings (`/v1/reembed`) | 1 endpoint | **89.65** | 81.07 | 634.2 / 1544.3 ms |
| **D** Full stack | + 32× parallel typed KG, beliefs, communities (`/v1/enrich`) | 1 endpoint | **93.86** | 88.16 | 1352.7 / 6417.0 ms |

Measured with disk cache off (`--cache-off`) on seven frozen suites — 1,776 documents,
280 queries, 0 forbidden hits, 0 provider errors in every tier. The ladder is strictly monotonic
(all-suite composite **67.53 → 70.26 → 81.07 → 88.16**; multi-hop & synthesis block
**D 79.84 vs C 67.01, +12.82 pp / 1.191×**). Tier D enriches the corpus into **6,465
quote-verified beliefs, 4,155 typed relations, 6,211 typed entities and 140 community summaries**,
using **534 rerank calls** and 165 LLM extraction calls. Tier D adds **+21.24 points** over the
keyless Tier A. Per-suite at Tier D: MuSiQue/2Wiki **0.917**, BEIR SciFact **0.919**, LongMemEval
**0.912**, cross-lingual **0.975**, GraphRAG governance **0.969**, cross-doc synthesis **0.858**,
hidden bridge **0.619**. On the decisive BEIR SciFact `standard` slice (477 docs / 60 queries)
Tier D scores **92.15** nDCG@10 against frozen v1's best **82.80** (**+9.35 pts**, 98.3%
Recall@10, 91.0% MRR@10); the same suite inside the full seven-suite matrix reproduces **91.89**
(**+9.09**, 98.3% Recall@10, 90.2% MRR@10). Tier D latency is printed as the receipt:
p50 `1352.7` ms / p95 `6417.0` ms, with the fast path at `449.4` ms p50 versus a matched Tier C
`407.8` ms (`1.102×`) for a `59.6%` escalation rate — the run resumed from its snapshot directory
after a 30-minute shell timeout under shared endpoint load, so wall-clock latency reflects shared
contention while every score covers all 1,776 documents and 280 queries. Method and per-suite
breakdowns: [`tier-comparison.md`](evals/tier-ladder/results/tier-comparison.md),
[`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md).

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

Apache-2.0. See [LICENSE](LICENSE). Built and maintained by **MOCA**.

**[Read the docs](https://docs.cortex.eco) · [Install a skill](https://cortexskills.org) · [Wire your harness](https://docs.cortex.eco/harness-wiring)**
