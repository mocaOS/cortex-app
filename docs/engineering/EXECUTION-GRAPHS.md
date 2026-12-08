# Cortex Execution Graphs

A Cortex execution graph is a bounded multi-agent plan written as data: one graph
file, one typed result per executed node, one run directory. Any harness that can
read files and run commands can follow it; harness features only change how nodes
are dispatched. The runner lives in `ops/execution/graph_runner.py` and reads
files only — it never dispatches an agent.

The same format serves two consumers:

- **Development orchestration** — coordinating engineers and agents on one
  repository, where a write must be isolated and a review must be real.
- **Cortex swarm compilation** — turning evidence into beliefs, where lenses
  extract and verify in parallel and exactly one governed writer commits.

<a id="contract"></a>

## 1. Contract

Graphs are JSON. `Validate` enforces the rules; the schemas are documentation for
external tooling.

| Schema id | File | Holds |
| --- | --- | --- |
| `cortex/graph@1` | `ops/execution/schemas/graph.schema.json` | nodes, edges, write domains, orchestrator budget |
| `cortex/node-result@1` | `schemas/node-result.schema.json` | one executed node's outcome |
| `cortex/run-record@1` | `schemas/run-record.schema.json` | the run's machine-readable ledger |
| `cortex/tiers@1` | `schemas/tiers.schema.json` | project tier bindings (`.cortex/tiers.json`) |

A graph requires `schema`, `id`, `outcome`, `finish_condition` and at least one
node. `pattern` is `baseline` or `CG-01`..`CG-11`; anything beyond the baseline
states its `escalation_reason` — the measured failure the structure answers.
Node ids are lowercase, unique, at most 64 characters.

Run state lives under `.cortex/runs/<run-id>/`: the graph copy, `run.json`, one
`<node-id>.result.json` per node, and the artifacts nodes produce. `.cortex/runs/`
is git-ignored except where a run is deliberately retained as evidence.

## 2. Nodes and capabilities

| Field | Meaning |
| --- | --- |
| `kind` | who executes: `code`, `tool`, `llm`, `check`, `human`, `store` |
| `role` | the job in words; required except on joins |
| `context` | `fresh`, `shared` or `none` (default `none` for code, else `shared`) |
| `inputs`, `outputs` | typed artifacts: paths plus schema names or short descriptions |
| `model` | tier (`cheap`, `standard`, `strong`, `orchestrator`) or a concrete model id |
| `model_reason` | evidence that the chosen tier holds; required for judgment on `cheap` |
| `budget` | `retry_cap`, `deadline_s`, `max_steps`, `max_tokens` |
| `run` | deterministic commands as argv arrays |
| `join` | declares the node a join over named branches |
| `required` | default `true`; whether a join may proceed without it |

**Capabilities.** `requires` is hard: a missing capability fails the node with
`no_capability`. `prefers` is soft: the planner degrades to a typed substitute
and says what it lost — for example `parallel` degrades to sequential dispatch
with the same join, and `spawn-subagent` on a shared context degrades to
same-context review whose findings are labelled as not independent. A degradation
is recorded, never hidden.

**Model tiers** are bound per project in `.cortex/tiers.json` (`cortex/tiers@1`):
which concrete model `cheap`, `standard` and `strong` mean, and what the
orchestrator runs on. The runner resolves tiers; it never hardcodes a model id.
What actually ran is recorded per NodeResult, read from the harness — a child may
run on a different model than its parent.

## 3. Edges and loops

- An edge is `from` → `to`, optionally gated by `when` (a condition on the
  source result, e.g. `failed`).
- A cycle is legal only when the edge carries `loop.cap` and at least one named
  `loop.stop`: `dry_round`, `max_iterations`, `budget`, `no_progress`, `human`.
- Every escalation beyond the baseline names the failure it addresses. A pattern
  chosen because it sounds sophisticated is a cost with no evidence.

## 4. Write domains

One writer per path set, or `read_only`.

- `write_domains` declares `{ id, writer, paths[], read_only? }`.
- A node with `writes` must be that domain's declared writer; a branch node never
  writes.
- Parallel branches return a patch built in a scratch copy and checked with
  `git apply --check` against the base. The single writer applies surviving
  patches after the join, gates, and review.
- A branch that produces changes cannot run the gates its change touches; expect
  integration gates to catch stale artifacts and broken fixtures, and budget a
  repair round for that.

## 5. Joins

A join is deterministic over recorded results. No result, no credit.

| Policy | Proceeds when | Use |
| --- | --- | --- |
| `ALL_REQUIRED` | every required branch `succeeded` | release gates, obligations |
| `COLLECT_ALL` | every branch reported; gaps recorded | coverage surveys |
| `QUORUM(k)` | at least `k` branches `succeeded` | multi-reviewer triage |
| `FIRST_SUCCESS` | one branch `succeeded` | redundant retrieval or variants |

Rules that keep joins honest:

- every join declares a `deadline_s`; a join without a deadline can wait forever;
- an unselected router branch is `not_activated`, not failed;
- a selected branch without a result is `blocked`, not passed;
- a required branch that is `skipped` or `timed_out` degrades the join and the
  degradation is recorded;
- conflicting findings on one subject are `CONFLICT`, never averaged — the owner
  resolves them;
- retries apply only to failed branches, within `retry_cap`.

<a id="cost"></a>

## 6. Cost

The orchestrator's context is a budget like any node's.

- `orchestrator.context_budget` is the token count it may carry before it
  continues fresh from the checkpoint; `fresh_after` names nodes after which it
  always does.
- Per-node `max_steps` caps assistant calls and `max_tokens` caps carried context.
  Past a cap the node stops with a handoff and a fresh child continues the same
  write paths.
- `run.json` keeps a per-node ledger — calls, input/cache/output tokens, context
  peak — plus `orchestratorShare` measured from the harness, never estimated by
  an agent.
- Leaf work performed in the orchestrator's own context is an escalation and
  carries a recorded reason per entry.

Planning formulas (`T` wall-clock, `C` tokens per node) are aids with stated
assumptions, not measurements: a diamond costs roughly
`T_snapshot + max(T_branch) + T_join + T_verify + T_integrate + spawn` and the
sum of branch tokens, because each branch re-reads its packet.

## 7. Run records

`run.json` (`cortex/run-record@1`) records the run id, the graph id, the tier
bindings in force, the orchestrator's sessions (start and end node, reason, peak
context), the per-node token ledger, and `orchestratorShare`.

Beneath the machine record sits the human checkpoint, which names in exact words:

- rulings and their owner's wording;
- the report ledger and artifact paths;
- what was verified versus merely claimed;
- resume steps, with child session identities marked same-session-only;
- `## Next action`, set to `closed` when nothing remains.

`checkpoint-hint` lists open runs for a session-start or post-compaction hook and
always exits 0.

## 8. Assurance

| Level | Meaning |
| --- | --- |
| guided | a human directs each step; the graph records intent |
| validated | each node's output is checked before the next node starts |
| mediated | the harness enforces capabilities, write isolation and cancellation |
| durable | the run survives session loss and resumes from the checkpoint |

Never call a step sandboxed without harness mediation. If the harness gives no
child process, the plan says so and the assurance level drops accordingly.

## 9. Patterns — CG-01 .. CG-11

All eleven are escalations from the **baseline**: one agent running plan → act →
check → repair with a repair cap, then stop and report. Choose a pattern because
the baseline failed in a way the pattern addresses, and keep the evidence of that
failure.

| Class | Patterns |
| --- | --- |
| Structural shapes | CG-01 pipeline · CG-02 diamond · CG-03 router · CG-04 orchestrator-workers · CG-05 staged diamonds |
| Bounded loops | CG-06 generate-check-repair · CG-07 plan-execute-replan |
| Control and lifecycle | CG-08 durable wait/resume · CG-09 handoff versus supervisor |
| Strategy overlays | CG-10 ensemble/quorum · CG-11 parallel guardrail |

**CG-01 Pipeline** — stages in sequence with a check between them and a bounded
back-edge to the failing stage (spec → implement → test → review). Use when each
stage's output is checkable on its own; avoid when stages need each other's
evolving judgment.

**CG-02 Diamond** — freeze a snapshot, fork independent read-only branches, join
by declared policy, reduce with provenance, verify, then one writer integrates.
Use when analyses of one frozen input are genuinely independent or several lenses
each need their own context. Branches never write.

**CG-03 Router** — a classifier selects one or more branches; unselected branches
are not activated. Routes fail closed: unknown input goes to a safe default or a
human, never to the permissive branch.

**CG-04 Orchestrator-workers** — the orchestrator decides subtasks at run time,
dispatches workers, collects typed results, and may re-plan inside a bounded loop.
Give it a context budget and keep worker outputs compact and by reference.

**CG-05 Staged diamonds** — a sequence of diamonds where each stage's join feeds
the next stage's snapshot. Use for multi-phase work where phase two depends on a
reduced phase-one result.

**CG-06 Generate-check-repair** — a producer, an independent checker and a bounded
repair edge. The repair loop caps at a small number of rounds and stops on
`dry_round` or `no_progress`; the checker must not be the generator.

**CG-07 Plan-execute-replan** — an explicit plan artifact, execution nodes, and a
replanning node that updates the plan rather than improvising. Cap steps and
tokens; stop when the plan is satisfied or the budget is spent.

**CG-08 Durable wait/resume** — a node yields to an external event (human
approval, remote job, sync) and the run resumes from the checkpoint. The wait
states its timeout and what happens on expiry.

**CG-09 Handoff versus supervisor** — either a linear handoff chain with explicit
artifacts, or a supervisor that keeps dispatching. Handoff is cheaper; supervisor
is for work whose shape is discovered.

**CG-10 Ensemble/quorum** — several independent attempts judged by a declared
`QUORUM(k)` join. Independence is the whole value: same-context attempts are one
attempt with extra cost, and the result must say so.

**CG-11 Parallel guardrail** — a release branch runs in parallel with read-only
guardrail lenses; the release proceeds only when the guardrails return no open
violation. The guardrail can block, never write.

<a id="harnesses"></a>

## 10. Runner surface

`python3 -m ops.execution.graph_runner <command>` — standard library only,
Python 3.11+, reads files, dispatches nothing.

| Command | Output |
| --- | --- |
| `validate <graph.json> [--run <dir>]` | errors versus warnings; with `--run`, leaf-work warnings |
| `plan <graph.json> --harness <profile> [--tiers <file>]` | capability resolution, typed degradations, session cap, per-node model |
| `join <graph.json> <join-id> --results <dir>` | deterministic join over recorded NodeResults |
| `checkpoint-hint [--runs <dir> …]` | the open run checkpoint to continue from |
| `profiles` | harness profiles and their evidence basis |

Exit codes: `0` ok or join may proceed, `1` problems or join blocked, `2` usage
error. `--json` makes every command machine-readable.

Harness profiles describe what is evidenced per harness — `generic` assumes only
file reads and allowed commands; `pi`, `opencode` and `claude-code` add what their
documentation supports. A profile is the caller's choice; nothing detects the
running harness. Confirm the profile is the harness this session runs in before
relying on a cell.

## 11. Cortex swarm compilation

The compilation graph turns evidence into governed belief. One shape, five
phases:

1. **Ingest** (`code`/`tool`) — fetch or receive evidence; record source identity,
   hash and retrieval time. No extraction yet.
2. **Lenses** (`llm`, fresh, read-only) — parallel entity, relation and conflict
   extraction over the same frozen evidence snapshot; each returns typed
   findings and citation spans.
3. **Join** (`code`) — `ALL_REQUIRED` over extraction lenses, conflicts surfaced
   as `CONFLICT` on the subject a relation touches.
4. **Verify** (`check`/`llm`) — exact quote verification against the evidence,
   standing policy check, duplicate and contradiction check.
5. **Write** (`llm`/`code`, sole writer) — submit through the WriteGateway, which
   owns standing, derivation edges, audit and cascade.

`ops/execution/templates/swarm-compile.graph.json` is the runnable form. Lenses
are read-only by construction; the writer is a separate node; the run record is
the compilation receipt, so a disputed belief can be re-derived from the same
evidence snapshot and the same lens results.

## 12. Failure modes

- join waiting forever because no deadline was declared;
- a skipped branch counted as passed;
- a partial result reported as complete coverage;
- two branches writing one path set;
- branch packets referencing a moving working tree;
- a required check dispatched beside the branches, then found blocked after
  their cost is spent;
- `QUORUM` over same-context attempts, producing certainty without independence;
- a repair loop without a stop condition, which is a leak with a schema.
