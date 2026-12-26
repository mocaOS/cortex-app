# Cortex execution plan · Agent retrieval and evidence paths · Waves 56–62

**For review · 24 December 2026 · awaiting go.** This packet defines work; it does not start it. [Product test and scorecard](../docs/v2/24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md) · [Execution graph](2026-12-24-agent-retrieval.graph.json) · [Graph rules](../docs/engineering/EXECUTION-GRAPHS.md) · [Checkpoint](../.cortex/checkpoint.md)

**Finish line:** from fresh installs on this machine, one agent can resume another's repository task, find the current evidence within a small context budget and make the right first edit. The result must survive corrections, compaction and restart. Prove the improvement against the pinned product, simple retrieval controls and unseen tasks. A working integration without measured gains is an intermediate milestone.

## 1. Decision and sequence

Use one OpenCode coordinator across as many context windows as necessary. Up to **32 concurrent `litellm/ds41-flash-local` children**, counting all active authors, repairs and reviewers. This is a concurrency limit, not a total assignment budget or an instruction to launch idle workers. Continue locally after each successful gate. Progress is tied to evidence, not a calendar or the length of one chat.

| Acceptance order | Deliverable | Initial + queued children | Integration author | Independent review |
|---|---|---:|---|---|
| 56 · Measurement | Reproducible baseline, traces, independent scoring and cost controls | 6 + 0 | `bind56` | `review56` |
| 57 · First use | Shared target, effective retrieval settings, authoring, approval and correction | 5 + 1 | `bind57` | `review57` |
| 58 · Handoff | Installed Pi ↔ Hermes, cold start, retry and current guidance | 4 + 1 | `bind58` | `review58` |
| 59 · Ranking | Higher zero-key and dense recall, complete excerpts and reliable abstention | 6 + 1 | `bind59` | `review59` |
| 60 · Graph | Persistent code relationships, bounded evidence paths and refreshed briefs | 5 + 1 | `bind60` | `review60` |
| 61 · Efficiency | Lower tail latency, model work and indexing cost at retained quality | 4 + 0 | `bind61` | `review61` |
| 62 · Qualification | Frozen candidate, real tasks, external evidence, reproduction and handoff | 2 + 0 | `bind62` | `methods62`, `integrity62` |
| **First pass** | **51 child assignments** | **32 + 4** | **7** | **8** |

Run the first **32** assignments together after `baseline`. Open all waves for independent scratch work on the same immutable input. The graph names the four queued jobs. Refill immediately on completion, prioritizing the earliest open wave and then longest wait. Start `bindNN` only after `inputsNN` contains its branches and the prior seal, then `checkNN` → independent verdict → `sealNN`. Later work is provisional until replayed on that exact parent. Reviews, integration and measurements stay independent. The graph runner validates, plans and joins; **OpenCode schedules work**.

**Scope to approve:** one continuous local campaign, including experiments, focused repairs and qualification where inputs are available. Keep packages, output and experiments on this machine. Retain local patches and evidence. No commit, push, release, deployment, external submission or changelog edit. Do not silently replace a missing runtime, model, dataset or independent evaluator. Keep paid services, private corpora and field trials out of the local lane unless explicitly authorized. Host and evaluation resources are separate from the child-slot count.

## 2. Start once, only after go

1. Read `AGENTS.md` → `CLAUDE.md` → [index](../docs/v2/00-INDEX.md) → [method](../docs/engineering/ENGINEERING-METHOD.md), [architecture](../docs/engineering/ARCHITECTURE-CONTRACT.md), [statistics](../docs/engineering/EVALUATION-STATS.md), graph rules → checkpoint. Read spec 24 and this packet. Record the go decision, scope and any later steering in the run checkpoint. Without go, stop at review.
2. Reconcile `HEAD` with observation base `a0f4b523ce9139043afa1d9fb5f58bc741f9f47f`. Inventory tracked **and untracked** files, including this packet. Preserve other work. Hash the selected product tree, packet, graph, lockfile, benchmark inputs and model configuration excluding credentials. Keep the original frozen base even when a later iteration starts from a better candidate.

```sh
GRAPH=plans/2026-12-24-agent-retrieval.graph.json
python3 -m ops.execution.graph_runner validate "$GRAPH"
python3 -m ops.execution.graph_runner plan "$GRAPH" --harness opencode
python3 -m ops.execution.graph_runner checkpoint-hint --runs .cortex/runs --json
git status --short --branch --untracked-files=all
git rev-parse HEAD
```

3. Resolve any matching open run **before** creating one. Set `RUN` to the absolute path of `.cortex/runs/<unique-id>/` and `STATE` to a private durable directory under `~/.local/state/agent-orchestration/<unique-id>/` on this machine. Export `BASE` as the absolute path of an immutable product copy under `$STATE` and `CACHE` as the verified input cache, separate from query caches. Keep private working copies, session handles and local configuration outside Git. Use disk-backed storage for checkpoints and patches; temporary files alone cannot recover a run. One coordinator owns the run. Use an exclusive run lock for scheduling and ledger writes; transfer ownership explicitly between sessions.
4. `preflight` verifies Python ≥3.11, Bun ≥1.4, Node ≥22, npm, `flock`, `timeout`, locked dependencies, working package resolution, tool capabilities, cancellation and isolation. Check actual capacity and existing jobs, not just CPU count. Reserve space for the base, reviewed candidate, outstanding patches, databases, backups and logs. Establish a free-space floor before dispatch. Serialize large builds, gates and benchmarks via the existing `heavy.lock`. Check that unrelated work is not distorting timings. Use a sanitized environment, never a real user store. Do not modify host-wide OpenCode configuration.
5. `baseline` records the raw outcomes of the unmodified product. Run the graph commands with the exported `RUN` and new output paths. Freeze module boundaries, a common example schema and separate scoring inputs. Record an observed failure as a baseline failure, not a failed measurement. A missing executable, malformed receipt or different split blocks the affected measurement. Never compare a quick/mock ladder to live scores.

## 3. Survive compaction and interruption

OpenCode [compaction](https://opencode.ai/docs/compaction/) summarizes history. **Disk is authoritative.** Keep the coordinator's working set to the active gate, compact dispatch table and links to artifacts. At 60,000 carried tokens, or earlier if the host's limit is lower, prepare a handoff. Checkpoint before every dispatch batch, after each completion, before and after a heavy command, and at each seal. A compaction may occur between any two steps. It neither resets budgets nor authorizes a new run.

| Durable state | Contents and owner |
|---|---|
| `$RUN/run.json` | [Run record](../ops/execution/schemas/run-record.schema.json), graph/packet digests, parent run, actual model and session budget ledger. Coordinator only. |
| `$RUN/checkpoint.md` | Original mandate, approved limits, decisions, last verified seal, scorecard gaps, active and blocked IDs, latest evidence paths, rollback and **one executable `## Next action`**. Use `closed` only once complete. |
| `$RUN/queue.json` and `events.jsonl` | Monotonic event number, node/attempt/round, parent digest, state, lease, slot, scratch ID, dispatch/start/deadline, output hash and review. Append transitions before side effects and reconcile afterward. Replace snapshots atomically. |
| `$RUN/<id>.result.json` | [NodeResult](../ops/execution/schemas/node-result.schema.json) for the current attempt. Retain immutable prior results and logs under `attempts/<id>/<n>/`; preserve nonzero exits. |
| `$RUN/seals/` and `$STATE/` | Ordered binary-safe patches including new files, tree and input hashes, independent verdicts, frozen control scores, commands, recovery recipe and experiment ledger. Store large artifacts by digest; no secrets, raw sessions or private source text in shared receipts. |

**Dispatch transaction.** Reserve `(run, round, node, attempt)` and its disjoint scratch path under the lock before launching a child. Record its actual session handle privately after launch. Count reserved, running, uncertain and cancelling leases against 32 until conclusively released. Do not ask children to delegate. Collect completion events, verify output hashes and transition the attempt exactly once. A late or duplicate completion can be archived but cannot overwrite an accepted result. No polling loops.

**Resume after every compaction or new session:**

1. Re-read the contract, root checkpoint, this plan and matching run checkpoint. Find the run by graph ID, approval and base digest, not simply the newest directory. Confirm a single coordinator owns it. Restore `RUN`, `STATE`, `BASE`, `CACHE`, `GRAPH` and the environment allowlist from the local record.
2. Verify packet, base, last seal, patches, dependencies and user-owned paths. Replay events newer than the queue snapshot and reconcile already returned results. If a receipt or byte changed, invalidate only its descendants. Never re-run a completed experiment because a summary omitted it.
3. Recover live child leases from harness evidence and completion notifications. Do not rely on stale session IDs or redispatch uncertain work. Confirm termination before assigning a replacement. Reuse the remaining attempt budget. Check that a partially completed command is stopped, preserve its logs and restart only from verified checkpoints. No overlapping writers or double-spending of model calls.
4. Rebuild the ready queue from successful predecessors; validate the existing run and re-evaluate pending joins. Continue the recorded next action, then refill. A session boundary is not a reason to pause for a new go. If ownership, user edits or a required resource cannot be reconciled, isolate the blocker and advance other independent work.

```sh
python3 -m ops.execution.graph_runner validate "$GRAPH" --run "$RUN"
python3 -m ops.execution.graph_runner join "$GRAPH" inputs56 --results "$RUN" --json
```

Use the actual pending join ID. Require `SATISFIED`, every named predecessor explicitly `succeeded`, no unresolved findings, correct model and unchanged artifacts. A skipped, unavailable or unactivated required branch earns no credit. Rehearse recovery between reservation and launch, after patch delivery before join, and after a seal before integration on a disposable run record before trusting a long run.

## 4. Operating rules for every assignment

- **Brief:** node, baseline/parent hash, spec section, input fixtures, exact scratch paths, return artifacts, positive and negative controls, deadline, steps and remaining cost allowance. Give reviewers the tested snapshot, diff and raw receipts, not the author's conclusion. Keep held-out cases and labels outside implementation contexts. Verify the exact child model in the catalog at dispatch; record a capacity shortfall and use fewer slots if needed.
- **One writer:** branches deliver patches from isolated copies; no child edits the live checkout. Reserve shared `engine.ts`, `server.ts`, CLI registration, schema migrations, exports and shared harness entry points for that wave's `bindNN`. Early branches supply independent helpers and tests against fixed contracts. Assign distinct files to every parallel author. Each `bindNN` is the sole scratch assembler on its reviewed predecessor. `integrate` is the only product-tree writer.
- **Verify:** check each patch against its source snapshot and the cumulative parent with `git apply --check`. Replay test-only patches on the parent to prove the intended failure, then run the assembled solution. Do not duplicate parent patches. Resolve overlap explicitly with the owner. Only the coordinator runs acceptance gates; a fresh reviewer checks the exact candidate. Seal ordered hashes, [slice record](../docs/engineering/SLICE-RECORD.md), review, result and rollback. Recheck any changed bytes.
- **Budget:** at most one repair per failed attempt sequence, preserving the original finding, deadline and usage. No repair on exposed confirmation data. On repeat failure, stop that branch, record a new hypothesis or blocker and replan from the last good seal. A different session is not a fresh retry allowance.
- **Machine:** use a separate FIFO heavy queue. Gate commands in the graph use `bash -c` for environment expansion where needed. Export a unique `OUT` under `$RUN/attempts/<node>/<n>/` for each invocation group. Use `flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 <seconds> …` once per heavy command, never recursively. Lock contention is not a test result. Use isolated copies for gates that regenerate tracked reports. Bound and reap owned process groups before session exit. No leftover benchmark, daemon or watcher.

## 5. Work packets and gate decisions

The [graph](2026-12-24-agent-retrieval.graph.json) owns IDs, exact branch roles, dependencies, commands and budgets. [Spec 24 §2](../docs/v2/24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md#2-what-must-improve) owns all numeric targets. The [architecture contract](../docs/engineering/ARCHITECTURE-CONTRACT.md#2-obligations) governs every wave. No new write door, implicit model dependency, user-data migration or autonomous execution of retrieved instructions.

### 56 · Baseline before optimization

The evaluation owner preserves the original ladder, split hashes, rubric, independent task IDs, tier identities and cost basis. Freeze the raw defaults separately from any calibrated diagnostic. Record current losses by retrieval stage and incident counts on at least one failing and one successful trace per major family. `bind56` assembles the evaluation-only patches, registers focused commands in the run manifest and runs the same evaluator against B0 and a deliberately broken control. Do not change the product here. Freeze a list of available datasets, installed runtimes, permitted models, maximum calls/tokens, disk and time budgets. Give code authors only development inputs.

**New evaluation entry point, delivered by `bind56`:** the graph's `evals/decision-support/src/agent-retrieval.ts --phase <name> --base <directory> --out <directory>` is a thin driver over existing suites, not a second scorer. `baseline`, `targets`, `handoff`, `ranking`, `paths`, `efficiency` and `qualification` select the checks in the matching wave. Run on the assembled scratch candidate and address B0 independently through its packed interface. Reject identical base/candidate module resolution when comparing builds. Emit a versioned manifest, tool versions, argv, per-case rows, explicit unavailable arms, hashes and distinct measurement/product verdicts. The `qualification` phase checks readiness only; `qualify` owns the sealed run. Freeze the scoring code and exercise every phase on tiny controls before accepting `seal56`.

### 57–58 · First usable milestone

`bind57` connects the shared target, model configuration, decision authoring and impact path across packaged clients. Preserve explicit paths, old stores and protocol versions. Test a fresh home, different working directories, disconnected server, explicit override, both literal and canonical scope names, unauthorized scope, missing coverage and status after correction. A default install must locate the intended project or report a clear error. Verify configured reranking actually executed on multiple candidates.

`bind58` connects the installed providers, discovery, task identity, grants, continuity, warnings and acknowledgments. Run the example in spec 24 §1 end to end in both directions from packed artifacts. Forced compaction, process restart and a correction between lookup and action are required. Distinguish a loopback protocol test from a real host invocation and from actual model behavior. A local seal requires two fresh processes loading the installed providers via their real entry points with no injected transport. If a host binary or model is unavailable, keep that claim open and the feature opt-in; a failed installed-provider test blocks the seal. Prepare install docs and catalog smoke checks locally. Use one pinned Python framework integration before further expansion.

### 59–61 · Retrieval improvement loop

These waves have a development loop **before** the final score. Continue until each target is measured and met, or record why progress is blocked. Use parallelism for independent hypotheses and trace analysis; keep timed comparisons on an otherwise quiet machine.

1. **Identify the bottleneck.** Bucket failures by missing candidate, rank displacement, wrong identity, missing path, incomplete visible quote, incorrect refusal, stale state or excess model/IO work. For each bucket record frequency × recoverable impact and a control that would refute the diagnosis. Work the highest-impact deficit first.
2. **Run competing experiments.** Start with one switch per intervention and the same development snapshot. Measure baseline, intervention alone, combined, and combined minus each retained intervention. Isolate indexing changes with a full rebuild; use identical read-only snapshots for pure query changes. Bootstrap paired differences, inspect paired losses and record cost. Do not tune from public benchmark question text, filenames, IDs, test labels or target-specific routing rules.
3. **Keep or remove.** Keep a change only if it improves the target failure class over its parent beyond measured noise or makes equivalent quality cheaper. Reject integrity failures, regressions beyond the spec, displaced direct support and false merges. Preserve the smallest successful combination. Remove losing paths and flags before the next seal. Record an explicit rejected experiment as a completed investigation, never as a passed product gate.
4. **Iterate with bounds.** Allocate up to three development rounds per optimization wave per campaign pass; log each hypothesis, config, digest, budget, results and decision. A round is a new run-local instance of the affected branches → join → bind → check → fresh review, not a retry of a failed gate. Preserve each round under its own ID and carry only the selected reviewed bytes into the seal. Stop an unproductive line after two rounds with <0.3 points improvement on the affected development score and <5% cost/latency improvement. Switch to the next documented failure mechanism. If the pass ends below target, open a linked follow-up pass from the best checked snapshot with a different hypothesis and fresh budgets within the approved total. Reuse only unchanged receipts; invalidate affected descendants. No infinite retuning, automatic spend extension or moving goalposts. If no supported hypothesis or resources remain, checkpoint the gap instead of claiming completion.

`bind59` owns ranking and final evidence packing, `bind60` owns grounded code edges and invalidation, `bind61` owns cost/latency control. Replay the same development suite on each cumulative build. A layer may remain experimental for downstream work; do not activate it by default on inconclusive evidence. Roles and intended changes are fast-layer unless they touch shared interfaces or persistent state. Rehearse old-binary reopen, rebuild, deletion, migration and rollback before accepting any slow-layer change.

### 62 · Qualification, review and integration

1. Freeze candidate **before** opening any confirmation cases. `bind62` produces a clean local replay kit with redacted receipts, exact argv, dataset digests and a verifier. Verify absence, fallback, skipped queries, partial files and changed inputs cannot pass. Run local gates. Use the existing tools below for the named tracks; additional drivers supplied by the assigned authors must be present, tested and pinned by `seal56`. The generic external command alone does not qualify an answer judge or a new tier.

```sh
# Examples for the qualification coordinator, only with verified local inputs and role budgets.
flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 7200 bun --no-env-file run evals/tier-ladder/src/run.ts --scale standard --tiers a,b,c,d --cache-dir "$CACHE" --cache-off --out "$OUT/ladder"
flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 14400 bun --no-env-file run evals/external-bench/src/runner.ts --suites beir_scifact_full,longmemeval_s_full --cache-dir "$CACHE" --out "$OUT/external"
flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 1800 bun --no-env-file run evals/ops-scale-bench/src/runner.ts --preset small --include-resilience --out "$OUT/scale" --json
```

2. Run B0 and candidate on the same pinned machine under identical conditions. Record local CPU results even if model roles are missing. With full prerequisites, run the official corpora, matched budgets and actual agents, plus an independent clean reproduction. A second workspace on this machine tests repeatability; it does not establish outside replication. Preserve raw attempts, compute intervals and grade every spec row `pass`, `fail` or `unmeasured` with an artifact, denominator and reason. Keep unmeasured claims open. Never substitute mock tiers or the development split.
3. `methods62` checks scoring, paired samples, splits, budgets, statistical uncertainty and claims. `integrity62` checks packaged behavior, authority, permissions, corrections, graph replay, sync, deletion and rollback. Both must clear the same digest. A failed quality claim means another development pass with new sealed data, not repeated peeks at the old set. A verified local improvement may be integrated with unqualified behavior disabled. Keep the campaign open while required evidence or targets are missing.
4. Apply reviewed bytes once, after confirming no drift. Re-run `git diff --check`, `bun run typecheck`, `bun run test:ts`, `bun run test:py`, `bun run test:e2e`, package smoke, installed quickstart and docs checks on an exact disposable copy. Confirm new suites are registered. If a canonical ladder update is earned, review its JSON and Markdown together with `apps/skills-portal/public/cortex/SKILL.md` and the rebuilt manifest (`node apps/skills-portal/scripts/build-manifest.mjs`); never overwrite canonical scores with an experimental run.
5. Roll back only the affected owned changes, preserving user work, current evidence, later writes and tombstones. Keep all failures, commands and pending gates. Report per-wave evidence, actual peak children, cost, unmeasured tracks and the next executable step. Set `## Next action` to `closed` only for a fully qualified run or explicit stop. Otherwise leave a precise continuation point. Inspect `ps -eo pid,etimes,pcpu,args | grep -i '[b]un'` and `ss -ltnp` and clean up this run's processes and disposable copies.

## 6. OpenCode continuation brief

```text
Read AGENTS.md, CLAUDE.md, docs/v2/00-INDEX.md, the engineering guides and .cortex/checkpoint.md.
Read docs/v2/24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md and plans/2026-12-24-agent-retrieval.md.
Check for explicit go and the matching run before any execution. Without go, remain in review.
On this machine, restore the last verified seal, queue, open attempts and next action. Never restart from a chat summary.
Use the 56–62 graph with up to 32 litellm/ds41-flash-local children. Respect leases, recover before refilling,
and keep one integration writer and one heavy queue. Checkpoint at each transition and across compactions.
Continue measurement, implementation, independent review and bounded improvement passes until the approved gates
are met or a concrete blocker remains. Preserve the original baseline; distinguish local checks from qualification.
Keep everything local. Do not commit, push, publish or deploy.
```
