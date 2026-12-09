# Cortex v2 — Operating Contract

Cortex v2 is an accountable, agent-first institutional knowledge graph. Every
belief traces to signed immutable evidence, every acceptance names who allowed
it under an explicit team policy, and every correction or deletion cascades
through the artifacts derived from it. This file is the contract for every
working session here.

Read in order: this file; `docs/v2/00-INDEX.md`; the engineering guide the change
touches under `docs/engineering/`; `.cortex/checkpoint.md` before resuming
unfinished work. `AGENTS.md` is an explicit-read adapter — no harness autoloads it.

## Monorepo map

- `packages/core` (`@mocaos/cortex-core`) — SQLite engine, WriteGateway, crypto,
  embedder, PPR, retrieval, TMS, sync, audit.
- `packages/mcp` — the 8-tool MCP surface; `packages/sdk` and `packages/cli` —
  typed client and operator CLI.
- `packages/adapters/pi`, `packages/adapters/hermes` — harness integrations;
  `demos/pi-institutional-swarm` — measurable reference swarm.
- `apps/skills-portal` — public skill catalogue and static manifest.
- `evals/` — statistics library, CLI and suites; `ops/execution/` — bounded
  multi-agent graph runner, schemas and templates.
- `docs/v2/` — product spec; `docs/engineering/` — method, contract, evaluation
  and execution doctrine; `apps/skills-portal/scripts/` — skills manifest tooling.
- `.cortex/` — live checkpoint and run records (`.cortex/runs/<run>/`).

## Operating loop — seven primitives

Every non-trivial change answers all seven in proportion to its size; the owning
artifact is named, never duplicated.

| Primitive | Question | Owning artifact |
| --- | --- | --- |
| Intent | What must stay true, for whom, and why? | `docs/engineering/ARCHITECTURE-CONTRACT.md` (OB table) |
| Compilation | What shape must the implementation fit? | same file, unit/boundary map |
| Evaluations | How do we know the promise survived? | `docs/engineering/EVALUATION-STATS.md`, `evals/` |
| Provenance | What produced this claim? | `.cortex/checkpoint.md`, `.cortex/runs/<run>/run.json` |
| Pace | How cautiously may this layer move? | slow-versus-fast layer table in the contract |
| Deletion | Can the old path disappear safely? | consumer inventory and retirement condition |
| Compaction | What no longer earns its complexity? | one authoritative home per rule |

## Proportionality

- **Patch** — a checkpoint line plus the checks the touched paths already have.
- **Slice** — a slice record (`docs/engineering/SLICE-RECORD.md`), affected
  obligations, oracle, result and limits.
- **Replacement** — a frozen gate, a survival pack, a consumer inventory and a
  demonstrated substitute.

Never write seven documents to satisfy seven primitives.

## Quality gates

Run from the repository root; a change is not done until applicable gates pass.

```text
bun run typecheck        # TypeScript, whole workspace
bun run test:ts          # core, mcp, sdk, cli, pi, conformance suites
bun run test:py          # evals, execution graphs, hermes (stdlib unittest)
```

A gate that cannot run is recorded as not run with its reason — never as passed.

## Benchmark-backed skill parity

Whenever the 4-tier benchmark ladder (`evals/tier-ladder/results/tier-comparison.{md,json}`) changes, the Cortex skill (`apps/skills-portal/public/cortex/SKILL.md`, rebuilt with `node apps/skills-portal/scripts/build-manifest.mjs`) MUST carry the latest verified 4-tier scores, latency/cost tradeoffs, and the progressive onboarding workflow (auto-detect and configure the best available endpoints for instant uploads, then guide benchmark-backed tier upgrades on request) so agent harnesses such as Hermes can give grounded configuration advice.

## Naming and anonymity hygiene

Cortex naming is the only naming: `cortex/*@1` schemas, `CG-01..CG-11` graph
patterns, `.cortex/` state, `ops/execution/graph_runner.py`, `evals/cli.py`.
Committed files carry no secrets, API keys, customer names, internal hostnames
or private repository URLs. Public references (specs, provider docs, standards)
are named directly; environment-specific values live in gitignored `.env` files.

## Navigation

- Product and spec: `docs/v2/00-INDEX.md` · live state: `.cortex/checkpoint.md`
- Doctrine, obligations, evaluations, graphs, slice record:
  `ENGINEERING-METHOD.md`, `ARCHITECTURE-CONTRACT.md`, `EVALUATION-STATS.md`,
  `EXECUTION-GRAPHS.md`, `SLICE-RECORD.md` — all under `docs/engineering/`
