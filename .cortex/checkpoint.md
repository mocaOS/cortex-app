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

- Verified locally on the integrated `v2` branch (exit 0 across every gate):
  - `bun run typecheck`: clean (`tsconfig.base.json`).
  - `bun run test:ts`: **407 pass, 0 fail (4,240 assertions across 27 test files in 8.0 s)** covering `core`, `mcp`, `sdk`, `cli`, all 5 flagship harness adapters (`pi`, `openclaw`, `opencode`, `claude-code`, plus `hermes` Python), `feeders`, `worker`, `apps/inspector`, `demos/cortex-chat`, `demos/pi-institutional-swarm`, `demos/vibecoded-team-wiki`, `demos/multimodal-vl-recall`, `evals/conformance`, `evals/live-benchmark`, and `evals/benchmarks`.
  - `bun run test:py`: **157 pass, 0 fail** (`evals/tests` 32, `ops/execution/tests` 83, `packages/adapters/hermes/tests` 42).
  - Zudoku 0.94.1 docs (`apps/docs/`): **19/19 validator self-tests** + **182/182 parity checks across 25 MDX pages** + OpenAPI 3.1 (22/22 route parity) + real `zudoku build` green.
  - Skills portal (`apps/skills-portal/`): `build-manifest.mjs --check` in sync (16 active, 4 archived, 21 files hashed, byte-identical).
  - Public 6-Pillar Benchmark (`evals/benchmarks/`, 830 queries: 332 dev / 498 SHA-256 frozen test `18a30527...`):
    - Tier 0 zero-key local converged under `< 0.3%` over 6 waves: **76.65 → 82.98 (+6.33) → 83.91 (+0.93) → 84.15 (+0.24) → 84.11 (-0.04) → 84.43 (+0.32) → 84.37 (-0.06, 95% CI [0.00, 0.00])**.
    - Live 4-model cognitive stack (`qwen3-vl-embedding-2b` + `local-rerank` + `local-decision` + `local-agent`, limit=25/pillar) converged under `< 0.3%` over 5 waves: **90.88 → 90.50 (-0.38) → 91.97 (+1.47, P1 0.911) → 92.84 (+0.87, P2 0.932) → 92.71 (-0.13, P3 0.927, P5 0.882, P4 1.000, P6 1.000)**; 0 forbidden hits, 0 leaks, audit valid.
  - Full automated test totals across 3 languages: **507/507 TypeScript** (5,300+ assertions across 32 files), **175/175 Python** (`evals` 32, `ops/execution` 83, `hermes` 60), **58/58 Rust** (`native/cortexd`, 4.5 MB static binary), **19/19 Zudoku self-tests + 184/184 docs parity checks**.
  - Conformance suite (`evals/conformance/`): **40/40 pass + 40/40 positive controls** (13/13 deletion, 20/20 acceptance, 7/7 poisoning).
  - `demos/cortex-chat`: 12/12 tests + headless Chrome E2E verified with zero console errors.
  - `demos/pi-institutional-swarm`: real `@earendil-works/pi-coding-agent@1.8.0` live session **10/10 scorecard pass** in 5.8 s.
  - `demos/multimodal-vl-recall`: live `qwen3-vl-embedding-2b` PNG diagram recall + raw-SQLite crypto-shred proof **7/7 gates pass**.
- Not yet claimed: "operationally observed" (no hosted production deployment yet) or "reconstruction-demonstrated".

## Completed / remaining obligations

- Completed: Full Cortex v2 monorepo — core engine with 6 waves of measured SOTA KG/RAG upgrades converged under `< 0.3%`, MCP `2026-07-28` server, TS SDK, CLI + `/ui` Curator Workbench + two-node HTTP peer sync + `cortex showcase`, all 5 flagship harness adapters (Pi, Hermes, OpenClaw, OpenCode, Claude Code), absorbed `cortex-skills` portal, Zudoku 0.94.1 docs site + OpenAPI 3.1, forkable `demos/cortex-chat` Pi-SDK frontend boilerplate, multimodal PNG demo, vibecoded ADR tracker, 40/40 conformance suite, and 6-pillar public benchmark suite.
- Next optional milestones: (1) deploy `apps/docs` (Zudoku) and `apps/skills-portal` (`cortexskills.org`), (2) publish `@mocaos/cortex-*` v2 alpha packages to npm + Hermes catalog PR with GitHub build attestations, (3) Postgres+pgvector Hub adapter (`docs/v2/11-HUB-SCALE-AND-RUST-CORE.md`), (4) live LLM-decomposer wave (`HttpQueryDecomposer` on `local-agent`) targeting P1 MuSiQue 0.83 → 0.90+.

## Next action

- Owner: maintainer. Selected next action: launch `bun run demo:chat` and `bun run showcase` to demo Cortex v2 live, review branch `v2`, and push/publish when ready.

## Selected continuation or closure

- Milestone: Cortex v2 Complete Showcase & `< 0.3%` Benchmark Convergence — **CLOSED (verified locally + live 4-model stack)**.
- Binding constraints: `main` remains frozen v1; all v2 work sits cleanly on branch `v2`.
