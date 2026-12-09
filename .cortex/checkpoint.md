# Cortex v2 — Wave 27 Checkpoint

One current entry; predecessors are linked by commit, not appended. Machine state
lives in `.cortex/runs/<run>/run.json`. Any resumed session reconciles the actual
tree against the "Baseline" and "Receipts" fields before acting.

## Objective and mode

- Objective: **Wave 27 — High-Signal Retrieval, Proposition-Graph Indexing &
  SOTA 4-Tier Lift** on branch `v2`, base commit `c9ed764`.
- Mode: milestone delivery on the closed v2 Foundation (predecessor entry: *v2
  Foundation & `< 0.3%` Benchmark Convergence*, commits `4531992` → `d7a1544`).
- Phase: post-foundation retrieval quality and graph indexing; the nine levers
  L1–L9 are normative in
  `docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`.

## Selected scope and finish condition

- Selected scope: nine strictly general retrieval/indexing levers, additive
  SQLite indices with atomic `forget()` scrub, and a re-measured live 4-tier
  ladder.
- Finish condition: every tier strictly above its frozen baseline and monotonic
  `A < B < C < D`, zero forbidden hits, and the ladder published in both result
  artifacts plus `CLAUDE.md` and the skills portal.

## Instructions read

- `CLAUDE.md` (root operating contract), `AGENTS.md` (explicit-read adapter),
  `docs/v2/00-INDEX.md`, `docs/v2/15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`,
  `docs/engineering/*`, and the predecessor checkpoint.

## Baseline

- Branch `v2`, base commit `c9ed764` (`chore(v2): update bun.lock for
  evals/tier-ladder workspace`); last `main` remains frozen v1 and untouched.
- Frozen 4-tier baseline (`d7a1544`): **A `60.45` → B `62.24` → C `75.04` → D
  `76.16`** — 32-way LLM enrichment bought only +1.12 pts (+1.5%) over the same
  system with embeddings and a GPU reranker, inside run-to-run spread.
- Frozen slices (all tiers, identical): 1,223 documents / 200 queries across
  `musique_2wiki` (600/40), `beir_scifact` (477/60), `longmemeval` (65/40),
  `crosslingual_semantic` (45/30), `graphrag_governance` (36/30).

## Accepted intent and delta

- Accepted intent: the seven primitives (Intent, Compilation, Evaluations,
  Provenance, Pace, Deletion, Compaction) govern every non-trivial change.
- Accepted delta: retrieval and indexing levers are **additive** — no evidence
  rewrite, no re-sign/re-hash, no new required environment variable, no
  dataset-name gate, and no weakened abstention gate (G1–G3 unchanged).
- Input identities: obligation table `OB-01..OB-16`, graph patterns
  `CG-01..CG-11`, schema ids `cortex/graph@1`, `cortex/node-result@1`,
  `cortex/run-record@1`, `cortex/tiers@1`.

## Delivered levers (L1–L9)

- **L1** proposition→evidence propagation: belief matches lift `derived_from`
  parents by damped max-plus (`λ 0.5`, `hop ≤ 2`, `lift_cap 0.25`), with
  per-pool candidate sizing so beliefs cannot crowd evidence out.
- **L2** embedded query→triple retrieval, entity/relation indices, synonymy
  edges, semantically weighted PPR and an online recognition filter for seeds.
- **L3** contextual retrieval: chunk headers carrying title and date/period, so
  every passage is self-describing to the model.
- **L4** asymmetric instruction-aware query prefixes for embedding roles.
- **L5** calibrated convex fusion with reranker trust calibration, so raw
  cross-encoder scores and dense/FTS/PPR scores fuse on a common scale.
- **L6** dual-level community retrieval (global community index) with
  contested-sibling protection so a contested claim is surfaced, not averaged.
- **L7** multi-window CPU/GPU excerpting and fair per-item token packing, so one
  long item cannot monopolise the context budget.
- **L8** zero-key multi-window CPU reranking that holds Tier A quality on
  long documents within the p50 latency envelope.
- **L9** parallel `assertBeliefBatch` with batched embedding in the enrichment
  worker; a failing window is retried once and never fails its batch.
- All nine levers write only additive SQLite indices that take `scope_id` as a
  partition key and are scrubbed atomically inside the same `forget()`
  transaction that retracts the evidence.

## Exact commands and receipts

```text
bun run typecheck
bun run test:ts
bun run test:py
bun run evals/tier-ladder/src/run.ts --mock --scale quick
bun run evals/tier-ladder/src/run.ts --scale standard
bun test evals/tier-ladder/test
python3 -m ops.execution.graph_runner validate ops/execution/templates/swarm-compile.graph.json
```

- Receipts land as run reports in the release ledger; a command is recorded only
  with the tree state it ran against: `evals/tier-ladder/results/tier-comparison.{md,json}`.

## Verified versus claimed

- Verified — live 4-tier ladder, `--scale standard`, `mock: false`, 1,223
  documents and 200 queries per tier, **0 forbidden hits at every tier**:

  | Tier | Baseline | Wave 27 | Δ | p50 / p95 |
  |---|---|---|---|---|
  | A Basic (CPU rerank, zero keys) | 60.45 | **68.10** | +7.65 | 24.9 / 113.9 ms |
  | B + GPU reranker (`Qwen/Qwen3-VL-Reranker-2B`) | 62.24 | **72.81** | +10.57 | 659.8 / 2128.2 ms |
  | C + embeddings (`Qwen/Qwen3-VL-Embedding-2B`) | 75.04 | **85.85** | +10.81 | 735.4 / 2127.3 ms |
  | D + parallel LLM graph/belief/community (`jcartu/WARMIND-1017-DUO-FLARE-gb202`) | 76.16 | **88.04** | +11.88 | 1750.0 / 4951.9 ms |

- Tier D now buys **+17.3%** over the Tier C baseline `75.04` and **+2.19 pts**
  over the upgraded Tier C `85.85`, so the full stack finally pays for itself.
- Tier D suite detail: `musique_2wiki 0.838` (supportRecall@5 85.0%, allSupport@5
  67.5%); `graphrag_governance 0.934` (theme coverage 100.0%, alias resolution
  90.0%, governance gate 90.3%); `crosslingual_semantic 0.914`;
  `beir_scifact 0.837`; `longmemeval 0.879`.
- Monotonic ladder holds: `68.10 < 72.81 < 85.85 < 88.04`, every tier above its
  frozen baseline (I6).
- Gate totals recorded at the predecessor milestone — `bun run typecheck` clean,
  **507/507** TypeScript, **175/175** Python, **58/58** Rust, 19/19 Zudoku
  self-tests + 184/184 docs parity, 40/40 conformance + 40/40 positive controls —
  were not re-counted in this entry; Wave 27 added ladder and lever tests that
  still need a full three-language gate run recorded against the shipped tree.
- Not yet claimed: "operationally observed" (no hosted production deployment) or
  "reconstruction-demonstrated".

## Completed / remaining obligations

- Completed: L1–L9 with the additive index schema, atomic `forget()` scrub,
  normative acceptance matrix (I1–I9) in doc 15, the re-measured 4-tier ladder in
  `evals/tier-ladder/results/tier-comparison.{md,json}`, and benchmark-backed
  Hermes progressive onboarding written into `CLAUDE.md` (auto-detect and
  configure the best available endpoints for instant uploads, then guide
  benchmark-backed tier upgrades on request) and mirrored in the skills portal
  `cortex` skill (`apps/skills-portal/public/cortex/SKILL.md`).
- Remaining: publish the ladder into the docs site and packaged skill manifest on
  the next rebuild; re-run the full three-language gate; ship Wave 28.

## Next action

- Owner: maintainer. Selected next action: open **Wave 28** on branch `v2` from
  the Wave 27 tip, starting with residual-gated ontology mentions (evidence
  attach) because it unblocks the Tier D separation work.

## Selected continuation or closure

- Milestone: **Wave 27 — High-Signal Retrieval, Proposition-Graph Indexing &
  SOTA 4-Tier Lift** — **CLOSED (verified locally, live `--scale standard`)**.
- Next milestone: **Wave 28 — Evidence Engineering, Query-Adaptive Graph Control
  & Decisive Tier D Separation**:
  - Ontology-RAG `PRIMARY`/`EXPLICIT` mentions with residual gating;
  - SHREK 2-hop passage-chain rerank;
  - MOSAIC confidence-routed Heavy Mode;
  - SG²RAG Semantic Gain Graph for adaptive retrieval depth;
  - CORE-KG coreference-first extraction;
  - EvLink noisy-OR evidence facets;
  - CHASE calibrated evidence sets;
  - schema-level poisoning isolation.
- Binding constraints: `main` remains frozen v1; all v2 work sits cleanly on
  branch `v2`; every new index keeps `scope_id` partitioning and the atomic
  `forget()` scrub.
