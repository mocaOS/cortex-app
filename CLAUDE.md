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

## Process hygiene

A gate, eval or benchmark must not outlive the session that started it. An
abandoned run keeps burning a core, holds ports and a deleted worktree open, and
silently skews every later timing-sensitive suite.

- Bound every long invocation (`timeout 900 bun run test:ts`,
  `timeout 1800 bun run evals/tier-ladder/src/run.ts …`) and reap the whole
  process group on expiry. Never background a suite and walk away from it.
- A suite that runs longer than its bounded budget is a failure to investigate —
  not a job to leave spinning. Infinite loops surface as `TIME ≈ ELAPSED` on one
  core in `ps`.
- Daemons, MCP servers and dev servers started for a probe, e2e run or benchmark
  are torn down in the same session, together with their wrapper shells, `tail`
  pipes and the `--dir` / `--home` sandbox they created.
- Never delete a directory a process is still running in. A process whose
  `/proc/<pid>/cwd` resolves to `… (deleted)` is an orphan and must be killed.
- Before handing back, confirm the machine is clean: `ps -eo
  pid,etimes,pcpu,args | grep -i '[b]un'` and `ss -ltnp`. Anything deliberately
  left running (a container, a dev server) is named in the hand-off rather than
  left to be discovered.
- Shared-host doctrine: heavy commands serialize under
  `flock ~/.local/state/agent-orchestration/heavy.lock` (≈7.8 GiB RAM), so a
  stray spinner directly steals budget from the next agent.

Recorded incident (2026-12-14): five `bun test` runs from a removed worktree
spun at 99.9 % CPU for four days (~5 cores, ~350 k CPU-seconds each) because a
hanging suite had no timeout and the shell was abandoned.

## Benchmark-backed skill parity

Whenever the 4-tier benchmark ladder (`evals/tier-ladder/results/tier-comparison.{md,json}`) changes, the Cortex skill (`apps/skills-portal/public/cortex/SKILL.md`, rebuilt with `node apps/skills-portal/scripts/build-manifest.mjs`) MUST carry the latest verified 4-tier scores, latency/cost tradeoffs, and the progressive onboarding workflow (auto-detect and configure the best available endpoints for instant uploads, then guide benchmark-backed tier upgrades on request) so agent harnesses such as Hermes can give grounded configuration advice.

## Changelog structure and public audience

`apps/docs/pages/changelog.mdx` is a **public, external-facing document** for
users, operators and integrators outside the repository — readers do not know
internal delivery terminology.

- **Required outline:** every dated release entry MUST follow the same outline
  as its neighbours: a `## <Month D, YYYY>` heading (optionally with the release
  in parentheses, e.g. `## December 17, 2026 (v2.0.1)`), followed by thematic
  `### <headline>` subsections with bulleted details underneath. Never publish a
  flat bullet-only release entry — the changelog's on-this-page navigation is
  generated from `###` headings, so a missing subsection level breaks the
  sidebar and page outline.
- **No internal campaign/wave jargon:** never mention internal wave or campaign
  markers (`Wave 50`, `Waves 45–49`, `W51`, `W27F`), internal task/probe IDs
  (`q54-warnings`, `q55-ocr-01`), frozen-file or harness bookkeeping, raw CI
  command logs, or package tarball SHA-256 tables in `changelog.mdx` (keep those
  in `.cortex/checkpoint.md`, execution plans or GitHub release bodies). Group
  entries by user-facing capabilities, public API/CLI/SDK changes, upgrade
  compatibility and honest scope limits. `apps/docs/scripts/validate-docs.mjs`
  enforces both the `###` outline and the ban on internal wave markers.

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
