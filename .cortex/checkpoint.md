# Cortex v2 — Bootstrap Checkpoint

One current entry; predecessors are linked, not appended. Machine state lives in
`.cortex/runs/<run>/run.json`. Any resumed session reconciles the actual tree
against the "Baseline" and "Receipts" fields before acting.

## Objective and mode

- Objective: stand up the Cortex v2 foundation — statistical evaluation toolkit,
  bounded execution graphs, engineering doctrine, core engine, MCP surface and
  the product specification — on branch `v2`.
- Mode: `bootstrap` (new monorepo, no v1 runtime carried forward).
- Phase: v2 Foundation — foundation docs, `evals/`, `ops/execution/`,
  `packages/core`, `packages/adapters/hermes`, `apps/skills-portal`.

## Selected scope and finish condition

- Selected scope: the v2 Foundation workstreams (statistics toolkit, execution
  graph runner, engineering docs, core and platform specs, core engine, Hermes
  adapter, skills portal, README/CI).
- Finish condition: every gate passes on the integrated tree and the
  engineering docs describe only Cortex-native paths and public references.

## Instructions read

- `CLAUDE.md` (root operating contract), `AGENTS.md` (explicit-read adapter),
  `docs/v2/00-INDEX.md`, `docs/v2/04-MCP-AND-PROTOCOL-CONTRACT.md`,
  `docs/engineering/*`.

## Baseline

- Branch `v2`, base commit `4531992` (`chore(v2): initialize TypeScript/Bun
  monorepo workspace root`).
- Workspace root carries `package.json`, `tsconfig.base.json`, `bun.lock`,
  `LICENSE`, `.github/ISSUE_TEMPLATE/*`; v1 monolith trees are preserved on
  `main` and absent here.
- `main` is frozen v1: read-only throughout v2 Foundation, never modified.

## Accepted intent and delta

- Accepted intent: the seven primitives (Intent, Compilation, Evaluations,
  Provenance, Pace, Deletion, Compaction) govern every non-trivial change.
- Accepted delta: v1's embedded apps platform, chat harness, Neo4j/Next.js
  monolith and mandatory server-side extraction bill are dropped; builders
  compose around Cortex via MCP, SDK, HTTP, CLI and skills.
- Input identities: obligation table `OB-01..OB-16`, graph patterns
  `CG-01..CG-11`, schema ids `cortex/graph@1`, `cortex/node-result@1`,
  `cortex/run-record@1`, `cortex/tiers@1`.

## Exact commands and receipts

```text
bun run typecheck
bun run test:ts
bun run test:py
python3 -m ops.execution.graph_runner validate ops/execution/templates/swarm-compile.graph.json
python3 -m ops.execution.graph_runner plan ops/execution/templates/diamond.graph.json --harness opencode
python3 evals/cli.py --help
python3 -m unittest discover -s evals/tests -p 'test_*.py' -v
python3 -m unittest discover -s ops/execution/tests -p 'test_*.py' -v
```

- Receipts land as run reports in the release ledger; a command is recorded
  only with the tree state it ran against.

## Verified versus claimed

- Verified locally on the integrated `v2` Slice 2 showcase candidate (exit 0 across all suites):
  - `bun run typecheck`: clean (`tsconfig.base.json`).
  - `bun run test:ts`: all 12 TypeScript test suites pass (`core`, `mcp`, `sdk`, `cli`, `adapters/pi`, `feeders`, `worker`, `apps/inspector`, `demos/pi-institutional-swarm`, `demos/vibecoded-team-wiki`, `evals/conformance`, `evals/live-benchmark`).
  - `bun run test:py`: 157 pass, 0 fail (`evals/tests` 32, `ops/execution/tests` 83, `packages/adapters/hermes/tests` 42).
  - `node apps/skills-portal/scripts/build-manifest.mjs --check`: 16 active, 4 archived, 21 files hashed, byte-identical on rerun.
  - `evals/conformance`: **40/40 pass + 40/40 positive controls** (13/13 deletion, 20/20 acceptance, 7/7 poisoning including `/v1/decisions` quarantine & implicit cross-`claimKey` contradiction), 0.0% forbidden-hit rate across 1k/10k/25k records.
  - On-disk SQLite WAL perf (post bit-vector cache + 2-hop PPR ego-graph): @1k recall p50 **3.80 ms** / p95 **12.4 ms**; @10k recall p50 **25.4 ms** / p95 **49.7 ms** (down from 362 ms); @25k vector leg **1.05 ms** p50.
  - 60-query Bilingual EN+DE Benchmark (`evals/live-benchmark`): Arm A naive **48.3% (29/60)** → Arm B Tier 0 zero-key local **83.3% (50/60)** → Arm C live 4-model stack (`qwen3-vl-embedding-2b` + `local-rerank` + `local-decision` + `local-agent`) **95.0% (57/60)** (10/10 implicit contradiction, 10/10 poisoning, 10/10 forgetting & abstention, 0% forbidden hits, MRR@5 **0.717**, NDCG@5 **0.880**).
  - Live Pi Swarm Session (`--live-direct`, `local-agent` + 4-model stack): **10/10 live scorecard checks pass** (14/14 tool calls ok, 8/8 verified citations, 2 contested items surfaced, 0 leaks, compaction checkpoint recorded).
- Not yet claimed: "operationally observed" (no hosted production deployment yet) or "reconstruction-demonstrated".

## Completed / remaining obligations

- Completed: Phase 0 foundation (`4c95034`) + Slice 2 showcase upgrades (`InMemoryVectorIndex` + 2-hop PPR ego-graph, `HttpDecisionsClient` `/v1/decisions`, `HttpReranker` `/v1/rerank`, multimodal `EvidenceMedia` + crypto-shredding, `OnnxLocalEmbedder`, `apps/inspector` dark-mode Graph Explorer & Curator Workbench mounted at `/ui` + `/v1/approve`, `packages/feeders` Git/Folder delta sync, `packages/worker` Agent-as-Compiler swarm worker, `demos/vibecoded-team-wiki` ADR tracker, `evals/live-benchmark` 60-query EN+DE 3-arm benchmark, `docs/v2/09-MODELS-AND-MULTIMODAL.md`).
- Next slice candidates: (1) install `@earendil-works/pi-coding-agent` native SDK runtime smoke alongside `--live-direct`, (2) live end-to-end multimodal image/PDF-page recall benchmark on `qwen3-vl-embedding-2b` + `local-rerank`, (3) local CPU ONNX integration test (`granite-97m` / `mozilla-en-de`), (4) hub/S3 peer sync daemon & Hermes plugin catalog attestation PR.

## Next action

- Owner: maintainer. Selected next action: showcase `cortex serve` (`/ui` Graph Explorer & Curator Workbench) + `bun run demo` + `evals/live-benchmark` results, or kick off Slice 3 (live multimodal image/PDF benchmark + ONNX CPU test + peer sync daemon).

## Selected continuation or closure

- Milestone: v2 Showcase Slice 2 — **CLOSED (verified locally + live 4-model router)**.
- Binding constraints: `main` remains frozen v1; all new iteration lands on branch `v2`.
