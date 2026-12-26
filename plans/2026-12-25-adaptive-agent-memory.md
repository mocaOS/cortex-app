# Cortex execution plan · Adaptive learning and universal agent memory · Waves 63–72

**Approved for local execution · 25 December 2026.** [Specification](../docs/v2/25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md) · [Execution graph](2026-12-25-adaptive-agent-memory.graph.json) · [Graph rules](../docs/engineering/EXECUTION-GRAPHS.md) · [Checkpoint](../.cortex/checkpoint.md)

## 1. Execution model and concurrency

- **Coordinator:** one OpenCode coordinator maintaining durable run state across compaction windows under `.cortex/runs/<run-id>/` and private scratch state under `~/.local/state/agent-orchestration/<run-id>/`.
- **Parallel worker pool:** up to **32 concurrent `litellm/ds41-flash-local` subagents** (`DeepSeek 4.1 Flash 1214`), dynamically replenished as slots complete.
- **Strict write isolation:** every implementation branch works in an isolated scratch copy (`coord.py mkscratch`) with disjoint owned file paths and returns a verified binary-safe patch. Shared integration files (`engine.ts`, `server.ts`, `commands.ts`, `installer.ts`, `index.ts`) are modified only by the designated wave integrator (`bindNN`), and only the coordinator writes into the live checkout during `integrate`.
- **Independent verification:** every wave follows `branches -> join -> bindNN -> checkNN -> independent reviewNN -> sealNN`. Reviewers never approve their own implementations.
- **Local scope only:** no git commits, pushes, tags, releases, deployments, external submissions or `CHANGELOG.md` edits without explicit user approval.

## 2. Wave sequence and opening 32-slot matrix

| Wave | Focus | Opening branches | Integrator | Reviewer(s) |
|---|---|---:|---|---|
| **63** | Measurement integrity, raw-artifact qualification & unified recall finalizer | 8 | `bind63` | `review63` |
| **64** | Agent-first activation, compact MCP (`<= 60 KB`/`<= 30 KB`), local Python & real-host E2E | 6 | `bind64` | `review64` |
| **65** | Persistent L0–L6 learning lifecycle, living pages, reversible curation & portable archive | 5 | `bind65` | `review65` |
| **66** | Adaptive cheap-first retrieval, MaxP structure chunking, 10+ language support & multi-session coverage | 5 | `bind66` | `review66` |
| **67** | `CLOSE`/`MEET` graph paths, movement-stable code graph & counterfactual graph ablation | 3 | `bind67` | `review67` |
| **68** | Citation-complete grounded packets, conflict surfacing & ambiguity clarification | 1 | `bind68` | `review68` |
| **69** | Deterministic PDF/table/bbox structure extraction & fielded document retrieval | 1 | `bind69` | `review69` |
| **70** | 10k/60k SQLite fast-path (`<= 250–500 ms` p95), backpressure, Tier D ablation & source freshness | 2 | `bind70` | `review70` |
| **71** | Apache-2.0 third-party license/NOTICE audit, `models.lock` & accessible Inspector review/consent | 1 | `bind71` | `review71` |
| **72** | Clean-commit full qualification (B0/B1/Candidate), methods & integrity reviews, integrate & gates | — | `bind72` | `methods72`, `integrity72` |

## 3. Continuous optimization and stopping rules

1. After each wave seals, run paired benchmark diagnostics on the assembled candidate against B0 (`a0f4b523`) and B1 (Waves 56–62 snapshot).
2. Where a target in Spec 25 §3 has clear general-IR or systems headroom, dispatch competing parallel optimization branches (up to 3 rounds per optimization wave), run leave-one-out ablations, keep only statistically supported general wins, and remove losing paths before re-sealing.
3. Never fit product code to benchmark text, fixture entities, query IDs or test splits. Every new pure module requires positive and adversarial unit tests.
4. Serialize heavy builds, full test suites and timed benchmarks under `flock ~/.local/state/agent-orchestration/heavy.lock` with explicit `timeout -k 10`.

## 4. Compaction recovery

On session resume or compaction:
1. Read `CLAUDE.md`, `.cortex/checkpoint.md`, `.cortex/runs/<run-id>/checkpoint.md` and `queue.json` (rebuilt from append-only `events.jsonl`).
2. Reconcile any completed child patches on disk via `verify_patch.py`, never re-dispatching verified work.
3. Continue from `## Next action` and refill open slots up to 32 until Wave 72 `gates` and `handoff` complete.
