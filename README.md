<div align="center">

# Cortex v2

**Accountable Institutional Knowledge Graph for Agent Swarms**

Memory an organization can check: every belief traces to signed evidence, every acceptance names who allowed it, and every correction cascades deterministically through every derived artifact — running in milliseconds on your own machines over MCP.

![TypeScript](https://img.shields.io/badge/TypeScript-Bun%20%2F%20Node%2022%2B-3178C6)
![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB)
![Storage](https://img.shields.io/badge/Storage-embedded%20SQLite%20%2B%20FTS5-003B57)
![License](https://img.shields.io/badge/License-Apache--2.0-D22128)

[Specification](docs/v2/00-INDEX.md) · [Quickstart](#60-second-quickstart) · [Monorepo map](#monorepo-map) · [How it compares](#how-cortex-v2-compares-honestly) · [Skills](https://cortexskills.org)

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

## 60-second quickstart

Requirements: [Bun](https://bun.sh) 1.4+ (Node 22+ also works for the engine), Python 3.11+ only for the Python test suites.

```bash
git clone https://github.com/mocaOS/cortex-app.git cortex-app
cd cortex-app
git checkout v2

bun install            # ~15 s, no native build addons
bun run demo           # Pi SDK swarm: evidence in, accountable beliefs out
bun run test:ts        # core + mcp + sdk + cli + pi adapter + conformance
bun run test:conformance
```

`bun run demo` runs `demos/pi-institutional-swarm` end to end: agents record signed evidence, assert beliefs, a scripted human curator accepts what policy requires, a correction cascades through summaries, and the run prints the audit chain verification. No API keys, no network, no model download — the built-in deterministic multilingual embedder is enough.

Then start the local server and point a harness at it:

```bash
npx @mocaos/cortex init      # creates ./.cortex/cortex.db and a principal keypair
npx @mocaos/cortex serve     # MCP + HTTP on http://127.0.0.1:8787
```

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

## The eight tools

Every harness, SDK and HTTP client gets exactly the same surface. No tool explosion, no per-framework forks.

| Tool | Does | Returns |
|---|---|---|
| `cortex_recall` | Evidence-first hybrid recall in one scope | Verbatim evidence first, labelled beliefs second, `instruction: false` envelope, or `"nothing_known"` |
| `cortex_record` | Immutable signed evidence | SHA-256 + Ed25519 signature, optional crypto-shred key |
| `cortex_assert` | Belief with citations, entities, relations | Verified belief, standing computed against scope policy |
| `cortex_forget` | Deletion by evidence, belief or value | Cascade report, tombstone, audit hash |
| `cortex_graph` | Entities, multi-hop neighbors, `why(beliefId)` | Derivation tree back to signed evidence |
| `cortex_work` | Work orders (atomic lease), intents, handoffs | Leased state, operation JSON, cited beliefs |
| `cortex_watch` | Local change deltas at recall time | What changed, why, since when |
| `cortex_scopes` | Scopes and policies | Membership, thresholds, approval mode |

## Monorepo map

```
cortex-app/
├── packages/
│   ├── core/                  # @mocaos/cortex-core — engine, WriteGateway, SQLite, PPR, TMS, sync
│   ├── mcp/                   # @mocaos/cortex-mcp — the 8 tools, stdio + stateless HTTP
│   ├── sdk/                   # @mocaos/cortex-client — typed client over HTTP
│   ├── cli/                   # @mocaos/cortex-cli — init, serve, import-v1, verify-audit
│   └── adapters/
│       ├── pi/                # @mocaos/cortex-pi — Pi SDK extension
│       └── hermes/            # Hermes MemoryProvider plugin (stdlib Python)
├── apps/skills-portal/        # Skills content + portal, served at cortexskills.org
├── demos/pi-institutional-swarm/  # Measurable reference demo (Pi SDK)
├── evals/
│   ├── lib/                   # Zero-dependency statistics: kappa, judge calibration, retrieval
│   ├── cli.py                 # 12 evals subcommands, --json, honest exit codes
│   ├── conformance/           # The public conformance suite
│   └── tests/
├── ops/execution/             # Bounded multi-agent execution graphs (cortex/*@1 schemas)
├── skills/archive/            # v1-only skills, kept visible and marked archived
├── docs/v2/                   # The v2 specification suite, start at 00-INDEX.md
└── .github/workflows/ci.yml   # CI matrix (TS, Python, skills manifest)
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

### Pi SDK: the measurable reference harness

`demos/pi-institutional-swarm` is not a screenshot. It creates a Pi agent session with `@mocaos/cortex-pi`, runs a small swarm through evidence ingest, parallel entity/relation/conflict lenses, a deterministic join, a verifier, and a governed write, then reports what the run actually did. `evals/lib/stats.py` scores it with paired comparisons and Rogan-Gladen judge calibration, so "the swarm got better" is a confidence interval, not a vibe.

### Hermes: the P0 fail-closed checkpoint

Hermes compresses long sessions, and every naive memory plugin loses data exactly there. Cortex installs as a native `MemoryProvider` at `$HERMES_HOME/plugins/cortex/`, archives the transcript before compression is allowed to proceed, and fails closed when the archive write fails. Missing memory becomes a loud error instead of a silent gap. That is the wedge we ship first because it is the failure every Hermes user has already felt.

## Verify it yourself

```bash
bun run typecheck
bun run test:ts
bun run test:py
bun run bench            # conformance latency and footprint numbers on your machine
```

The engine targets sub-5 ms signed evidence writes, sub-50 ms p95 recall at 100k–1M rows, and write-to-readable lag under 10 ms on laptop-class CPUs. `bun run bench` prints the real numbers for your hardware, including when they miss.

## Status

`2.0.0-alpha.1`. The core engine, MCP surface, Pi adapter, Hermes plugin, conformance suite, skills portal and specifications are in this tree. Hub mode, replica sync across machines, and the optional native core are staged behind the roadmap in [docs/v2/08-ROADMAP-AND-BENCHMARKS.md](docs/v2/08-ROADMAP-AND-BENCHMARKS.md). Pin a commit; APIs may move between alphas.

## License and attribution

Apache-2.0. See [LICENSE](LICENSE).

Cortex is built and maintained by **MOCA**. The v2 engine, specifications, conformance suite and this README are original work; the public safety-net ideas we build on (HippoRAG-2 Personalized PageRank, Reciprocal Rank Fusion, bi-temporal validity, Rogan-Gladen prevalence correction) are cited at their point of use in `docs/v2/`.
