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

- Verified locally on the integrated `v2` candidate (exit 0 across all suites):
  - `bun run typecheck`: clean (`tsconfig.base.json`).
  - `bun run test:ts`: 115 pass, 0 fail (1,037 assertions across `core`, `mcp`, `sdk`, `cli`, `adapters/pi`, `demos/pi-institutional-swarm`, `evals/conformance`).
  - `bun run test:py`: 157 pass, 0 fail (`evals/tests` 32, `ops/execution/tests` 83, `packages/adapters/hermes/tests` 42).
  - `node apps/skills-portal/scripts/build-manifest.mjs --check`: 16 active, 4 archived, 21 files hashed, byte-identical on rerun.
  - `bun run demo`: 15/15 gates pass; paired before/after fixed=10, broken=0, delta=+0.833, p=0.001953, offline audit chain 43/43 signatures valid.
  - `evals/conformance`: 13/13 deletion steps, 20/20 acceptance tests, 5/5 poisoning resistance tests (38/38 positive controls), 0.0% forbidden-hit rate.
  - Live cross-language E2E: Python Hermes provider ↔ TypeScript `cortex serve` daemon (idempotent v2 fail-closed checkpoint, cascading forget, prefetch-cache invalidation, positive control).
- Not yet claimed: "operationally observed" (no production deployment yet) or "reconstruction-demonstrated".

## Failures, skips, not run

- `apps/skills-portal` Next.js build is independent of `tsconfig.base.json` (excluded from root typecheck; portal data layer verified via manifest check).
- Local CPU ONNX embedder (`@huggingface/transformers`), optional reranker/decision hooks, multimodal evidence ingestion, and in-memory binary-vector cache for 100k+ rows are tracked as the next iteration slice.

## Retained scratch and evidence

- Conformance receipts: `evals/conformance/results/conformance-report.{json,md}`.
- Measurable Pi swarm demo receipts: `demos/pi-institutional-swarm/results/latest-report.{json,md}`.

## Run handoff

- Resume by reading `CLAUDE.md`, `docs/v2/00-INDEX.md`, and this checkpoint.

## Temporary mechanisms and retirement

- None.

## Completed / remaining obligations

- Completed: Phase 0 specification suite (`docs/v2/00–08`), core engine (`@mocaos/cortex-core`), MCP 2026-07-28 server (`@mocaos/cortex-mcp`), TS SDK (`@mocaos/cortex-client`), CLI/HTTP daemon (`@mocaos/cortex`), Pi extension (`@mocaos/cortex-pi`), Hermes v2 MemoryProvider (`packages/adapters/hermes`), absorbed skills portal (`apps/skills-portal` + `skills/archive`), measurable Pi swarm demo (`demos/pi-institutional-swarm`), deterministic conformance suite (`evals/conformance`), statistical eval toolkit (`evals/lib/stats.py`), and bounded execution-graph runner (`ops/execution/graph_runner.py`).
- Next slice candidates: (1) local CPU ONNX multilingual embedder + optional HTTP reranker & typed decision hooks (`POST /v1/decisions` / `/v1/rerank`), (2) in-memory binary-quantized bit-vector cache to push 10k–100k recall under 15 ms p95, (3) multimodal (image/PDF) evidence support for VL embedders/rerankers, (4) `cortex worker` scheduled builder loop + live `@earendil-works/pi-coding-agent` SDK benchmark run, (5) read-only graph & curator approval UI.

## Next action

- Owner: maintainer. Selected next action: choose which Phase 1 slice to implement next on branch `v2` (recommended: wire optional reranker + decision-model + in-memory bit-vector cache + live Pi SDK benchmark).

## Selected continuation or closure

- Milestone: v2 Phase 0 Foundation — **CLOSED (verified locally)**.
- Binding constraints: `main` remains frozen v1; all new iteration lands on branch `v2`.
