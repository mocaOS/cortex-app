# Cortex engineering plan · Waves 50–55

**Ready for local implementation · 23 December 2026.** Base for observations: `2eb276f25de43c7bfe8b2932be1bb4d5d50cc1fd` (2.1.5). [Product specification](../docs/v2/23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md) · [execution graph](2026-12-23-trustworthy-answers.graph.json) · [execution rules](../docs/engineering/EXECUTION-GRAPHS.md)

**Finish line:** a person can verify which rule applies to their project, correct it and resume in another agent. The next agent must either show the current decision with the right evidence or explain why a decision cannot be established. The basic journey runs locally with no keys. The first deliverable is a reliable way to observe failures in the installed product.

## Parallel execution and integration order

**Use 32 concurrent `litellm/ds41-flash-local` slots plus a separate coordinator.** For `target=55`, all six waves open on the same frozen baseline. There are **68 work assignments**, including seven independent reviews. Forty assignments are immediately eligible. Dispatch the 32 in `orchestrator.initial_dispatch` together, then keep filling freed slots from the eight queued assignments and newly unblocked dependencies. Count active children across the entire run, including reviewers and repairs. A completed assignment releases its slot immediately.

| Wave | Opening work on the common base | Start now | Ready in queue | Total assignments | Cumulative integration requires | Reviewer |
|---|---|---:|---:|---:|---|---|
| **50** | Packaged journey, independent fixtures, evaluator and external runner | 6 | 0 | 8 | `inputs50` → `bind50` | `a04` |
| **51** | Sufficiency, storage paths, bilingual matches, scopes and route tests | 5 | 1 | 8 | W50 + `inputs51` → `a07` | `a08` |
| **52** | Contracts, approval, clocks, references, excerpts and wire fixtures | 6 | 2 | 13 | W51 + resolver and retrieval → `a12` → `a13` | `a14` |
| **53** | Preview, table, localization, seeds and correction controls | 5 | 2 | 12 | W52 + impact → `a16`; assembled UI → `a19` | `a20` |
| **54** | Turn contract, Pi and Hermes drivers, archive parser and delivery state | 5 | 1 | 13 | W53 + shared state → `a21`; assembled clients → `bind54` | `a26` |
| **55** | Task cases, statistics, resource metering, verifier and study design | 5 | 2 | 14 | W50 for harnesses; W54 for product replay and `bind55` | `a31`, `a32` |
| **Total** | | **32** | **8** | **68** | | **7** |

The wave numbers define **the order in which results can be accepted**. For example, while the installed-package tests run in W50, W52 can build the authority resolver, W53 can implement the keyboard interface and W54 can exercise client callbacks with a fake transport. Each remains provisional until it passes against its reviewed predecessor. Only the coordinator applies the final verified sequence to the product tree.

Use `target=55` unless explicitly asked for a shorter prefix. For a smaller target, follow the `target >= NN` edges from `baseline`, restrict all work to reachable nodes and take the one `target = NN` integration edge. Combine all eligible opening and queued tasks up to 32. A failed gate blocks dependent integration. Preserve independently completed work and its receipts. Do not silently change the target. The implementation run stops before any commit, push, release, deployment or changelog entry. Describe future changes in terms of observed Cortex behavior, user benefit, proof and limitations.

## Start here

1. Read [AGENTS.md](../AGENTS.md), [CLAUDE.md](../CLAUDE.md), [the index](../docs/v2/00-INDEX.md), the [engineering method](../docs/engineering/ENGINEERING-METHOD.md), [architecture](../docs/engineering/ARCHITECTURE-CONTRACT.md), [evaluation](../docs/engineering/EVALUATION-STATS.md), execution rules and [checkpoint](../.cortex/checkpoint.md). Reconcile historical instructions with the actual checkout. Read specification 23 and this plan. Preserve all local work, including untracked plans. Never operate on a real user database.
2. From the repository root on the execution VM, validate the graph and inspect model resolution. The runner validates, plans and joins. It lists **all** nodes in file order. The coordinator evaluates edges, enforces the graph's `orchestrator` scheduling fields, dispatches children and runs commands. These fields describe the scheduling policy for the coordinator; the runner does not allocate slots.

```sh
GRAPH=plans/2026-12-23-trustworthy-answers.graph.json
python3 -m ops.execution.graph_runner validate "$GRAPH"
python3 -m ops.execution.graph_runner plan "$GRAPH" --harness opencode
git rev-parse HEAD
git status --short --branch --untracked-files=all
```

3. Run `preflight`. Check Python ≥3.11, Bun ≥1.2, Node ≥22, npm ≥10, `flock`, `timeout`, disk, cancellation, isolation and the model catalog. Verify 32 concurrent child slots and the exact `litellm/ds41-flash-local` binding for each child. If unavailable, report `no_capability` and the actual limit. Never silently substitute a model, launch nested delegations or use live product providers, private inputs, external datasets, participant studies or paid operations during the local run.
4. On a fresh checkout, create the lock directory and provision dependencies from the locked workspace using the VM's approved package source. Reuse a verified local cache for package smoke. Ensure independent writable workspaces resolve their own local packages, including symlinks. Use copy-on-write copies or an equivalent isolation mechanism. Never share mutable build outputs, homes or databases between children.

```sh
mkdir -p "$HOME/.local/state/agent-orchestration"
flock -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 600 bun --no-env-file install --frozen-lockfile
```

5. Create a unique run ID. Keep host-side dispatch state, scratch copies and logs below `~/.local/state/agent-orchestration/<run-id>/`. Put project receipts under the ignored `.cortex/runs/<run-id>/`. Set `RUN` to its absolute path in every shell using these examples. Record the actual base, SHA-256 digests of this packet and inputs, status, user-owned paths, tool versions, target and resource limits. Exclude `.env*`, credentials, databases, other checkouts and logs. The observation base predates this planning packet. Reconcile any product drift before dispatch.
6. Execute `baseline` exactly as written in the graph. Save stdout separately from diagnostics. Parse `run.calibration.testMetrics`, `run.calibration.g3Passed`, `run.ingest.errors` and `run.splitHash`. Inspect the dry-run `steps[].argv` target on disk. The benchmark can exit 0 with a failed quality gate; a dry run can plan an absent executable. Both are valid baseline observations. Missing results or unexplained input changes block the measurement. Pin the existing regression cases and their labels, the specified development rubric and file ownership before starting all six waves.

### Dispatch and refill

- **Launch:** reserve all 32 initial slots atomically in the run ledger. Dispatch the listed children in parallel without waiting for a first result. The `pNN-*` and `qNN-*` nodes deliver real modules, fixtures or tests. The `q` prefix records initial queue priority only. Every selected task is required.
- **Refill:** on every completion, failure, cancellation or newly satisfied dependency, recompute readiness. Start each ready check or join promptly. Refill slots immediately up to `min(32 − active children, ready children)`, prioritizing the earliest unsealed wave and then longest wait. A new task may start before the other 31 finish. Never schedule a child just to wait for a predecessor. Only a shortage of independent work, a blocker or actual capacity limits justify free slots. Keep reviews independent.
- **Accounting:** record assignment ID, attempt, actual model, start and finish times, snapshot digest, current owner, peak active count, ready queue depth and any capacity shortfall. Count a running or cancelling child until it has stopped. The coordinator and deterministic checks consume no child slots. Preserve one heavy-command queue for this graph. A child returns its proposed expensive check to the coordinator and releases its slot; lightweight work can continue in parallel with the locked command.
- **Isolation:** assign disjoint scratch files before launch. Give each `p`/`q` node its own module or test file under its named area, named after its ID if needed. New pure helpers accept typed values and use local test doubles. Reserve shared files such as `engine.ts`, `server.ts`, CLI registration, exports, SDK schemas and root test registration for their named owners. Give early branches a versioned contract or fixture instead of a dependency on an unfinished implementation. No cross-branch reads of live worktrees.
- **Readiness:** an ordinary edge requires a validated success and unchanged artifacts. Follow a review edge only on a passing verdict. Each join requires every ID in `join.over`. A seal unlocks only its explicit successors. For example, `seal50` can start W51 wiring and three W55 harness tasks concurrently. Advance independent work while a failed branch is being repaired. Never accept, measure or promote a speculative patch as part of the product until replayed against the reviewed parent.

### Reference observations to reproduce

| Check at 2.1.5 | Baseline | Required proof |
|---|---|---|
| Installed CLI, clean homes | Unrelated policy query returned release evidence twice. Default database is under the home directory. | `a01` captures both statuses, actual path, positive citation, two URIs and two runtimes. `check51` requires correct behavior. |
| Expanded calibration, 64 development / 96 test | `cortex-ngram-hash-v2@256`, dev-selected threshold ≈0.060912; 30/63 correct abstentions, 1/13 false abstentions; hard negatives failed 17/19. | On the unchanged split require ≥57/63 correct abstentions, ≤1/13 false abstentions and ≤1/19 hard-negative errors. The 19 are a subset of 63. |
| Remaining controls | 9/10 direct, 6/10 conflict, 8/10 temporal; zero observed forbidden, archived and cross-scope leaks. | Hold each floor independently. Account for all 96 rows: 63 + 13 + 10 conflict + 10 temporal. Keep direct cases inside the answerable group. |
| External profile | Dry run names `evals/external-bench/src/runner.ts`; the file is absent on this base. | Run two real scoring paths on tiny isolated fixtures through the child and parent drivers; check the resulting manifests and rejection cases. |

The frozen calibration split hash is `940cfdf20cdfe0958c921be1f129fba37a01e89268f89ae444558c7767cb5411`. Hash the evaluation code, labels and underlying cases separately. Preserve the development-only selection procedure; never install the observed threshold as a universal constant. These numbers measure retrieval decisions. Generated answer accuracy needs a separate reader trial.

## Operating a wave

**Brief each child** with its node ID, the immutable parent digest and path, exact inputs, its graph role, specification section, writable scratch paths, output directory, positive/negative controls, deadline and step cap. Give each author a private copy. Give reviewers a read-only assembled candidate, the original parent, diff, frozen checks and actual receipts. Reviewers may reproduce a concern in a disposable copy. Keep authors away from held-out labels and reviewers independent of the proposed rationale. The reviewer for a wave must have had no author role in it.

**Return a patch and evidence.** For each author, separate the test-only delta so a checker can reproduce the failing control on the parent. Include new files in the patch. Return a binary-safe diff relative to the assigned snapshot and the named graph artifacts. A child may run focused diagnostics. Only the coordinator runs acceptance checks on the assembled version. No direct edits to the shared tree by a child. Reject patches outside the brief, changes to frozen labels, generated results in tracked paths or unexplained dependencies. Record actual harness model, observations, inputs, digests and a [slice record](../docs/engineering/SLICE-RECORD.md) per wave.

**Join and verify.** Write one `<id>.result.json` per executed node under `$RUN` using [the result schema](../ops/execution/schemas/node-result.schema.json). Use `succeeded` only when the required deliverables and checks are present; a review with blocking findings fails. For each of the 21 joins, run the command below with its actual ID. Require `SATISFIED`, every listed branch explicitly `succeeded`, matching artifact hashes, correct model and no unresolved conflict. The coordinator must check these conditions even when the runner accepts `not_applicable`.

```sh
python3 -m ops.execution.graph_runner join "$GRAPH" inputs50 --results "$RUN" --json
python3 -m ops.execution.graph_runner validate "$GRAPH" --run "$RUN"
```

**Assemble in dependency order.** Every edge carries the upstream patch inventory and receipts, including through checks and joins. Named `inputs` highlight extra material for the brief. Compose the union of the parents' patches in topological order with ID tie-breaking. Deduplicate shared ancestors by node ID and digest, e.g. the W52 contract shared by `a10` and `a11` is applied once. Stop if two receipts disagree on a digest. First validate each delta on its authoring snapshot with `git apply --check`. At cumulative integration start with the newest reviewed predecessor, skip its already included patches, then recheck and apply the remaining deltas. Reject overlapping parallel edits, rerun test-only controls against the reviewed parent, then run the wave's `checkNN` including all new suites. Synthetic transports are insufficient at this stage. Review and seal the exact tested bytes, ordered patch digests, limits and next actions. Any input drift invalidates affected downstream receipts.

**Bounds and recovery.** Start each node's deadline on dispatch. Start a join's deadline once its last required direct predecessor starts, including prerequisite seals. Earlier branches retain their own deadlines. Use the graph's `max_steps` and `retry_cap`. Permit one repair for an identified failure, preferably by the same child. A replacement inherits the same assignment, remaining budget and attempt count. Preserve failed receipts, rerun affected checks and obtain a fresh verdict on changed bytes. No progress, a second failure, missing capability, unresolved disagreement or exhausted budget blocks that branch. Drain the remaining independent work and checkpoint the blocker. Never change a metric or remove a case to advance.

**Session boundaries.** Maintain [run.json](../ops/execution/schemas/run-record.schema.json) and a run-local `checkpoint.md` at every node boundary, including every seal. Record verified versus claimed results, active assignments, ready and blocked work, last valid seal and `## Next action`. Use measured usage or mark it unavailable. A wave boundary does not interrupt other waves. Before the coordinator reaches its 90,000-token planning budget, checkpoint at a safe boundary. Before transferring ownership, drain outstanding children if the harness cannot preserve them. On resume verify graph ID, target, base, ownership, hashes and active slots before dispatching. Never duplicate live assignments. Keep credentials and raw personal content out of receipts.

## Wave instructions and acceptance

The [graph](2026-12-23-trustworthy-answers.graph.json) owns commands, dependencies, output filenames and budgets. The [specification](../docs/v2/23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md) owns behavior, invariants and promotion thresholds. Commands referring to new entry points become runnable **after** their named author delivers them. All heavy checks run one at a time under `flock -w 60 ~/.local/state/agent-orchestration/heavy.lock timeout -k 10 <seconds> …`. Keep the lock on the outermost invocation only. Use disposable homes and sanitized environments; `--no-env-file` alone does not clear inherited variables.

### 50 · Make failures reproducible (§2)

- **`a01`** owns `scripts/release/quickstart-smoke.ts` and its dedicated tests. Reuse the tarball builder. `--observe` emits the observed positive and negative outcomes and fails on a broken installation, missing positive or invalid measurement. `--require` also fails on an incorrect refusal, missing citation, wrong scope or wrong resolved path. Run the documented query literally and repeat under a neutral source URI. Keep the consumer independent of source imports. Do not repair recall here.
- **`a02`** owns the `evals/decision-support/` evaluator, split builder, ordinary-recall adapter, mutation tests and root test registration. `p50-pairs` and `p50-edges` own separate fixture directories for 40 pairs and 40 edge cases (120 questions). Freeze stable IDs, input text and separate expected states, permissible values, required evidence sets and forbidden assertions per §8. Keep paired wording identical. Reject always-empty, always-default, request-as-grant and wrong-subject readers. Gold data stays on the scoring side.
- **`a03`** owns `evals/external-bench/`, `evals/credibility/` and necessary reproduction tests. Implement real suite dispatch, CLI validation, run-local `--out`, explicit `--fixture` execution and forwarding per §2. Exercise `STEP_IDS_WITH_OUT_FLAG`, profile prerequisites, receipt origin, cache isolation and offline verification. The direct fixture invocation without `--out` must use disposable storage and emit its report to stdout. A missing real input must never trigger fixture mode.
- **`bind50` → `check50` → `a04`:** connect the two development sets and the independent `p50-scores` controls. Freeze hashes, fixed CI sample, baseline candidate coverage, decisive excerpt coverage and omissions. In addition to graph commands, run the outer journey below in scratch. Require one receipt per requested suite, isolated outputs, known scores and a verifiable noncanonical parent. Repeat with a fresh output directory. Reject `--suites unknown`, trailing commas, mixed variants and an interrupted result. Record the failed pre-change journey separately. `a04` rechecks that every mutation fails for the intended reason. Freeze the gate packet in `freeze.json`.

```sh
flock -w 60 ~/.local/state/agent-orchestration/heavy.lock timeout -k 10 180 bun --no-env-file run evals/credibility/src/repro-runner.ts run --profile external --suites longmemeval_s_full,beir_scifact_full --fixture --out "$RUN/outer-fixture" --json
timeout 60 bun --no-env-file run evals/credibility/src/repro-runner.ts verify "$RUN/outer-fixture/manifest.json" --json
```

### 51 · Repair the real recall path (§3)

- **`a05`** traces gate eligibility, incidental lexical matches, property/subject binding and final packed support on CPU. Return pure helpers and tests; leave engine integration to `a07`. **`a06`** owns CLI scope/path presentation and documentation. Use separate route, bilingual, scope and exact-code suites from `p51-routes`, `p51-lang`, `p51-scopes` and `q51-codes`. Keep the installed oracle unchanged.
- **`a07`** owns `engine.ts`, `multi-scope.ts` and transport wiring. Reproduce the parent failure with the tests only. Compare the direct engine, daemon, CLI and federated results. Record what changed at each decision point. Keep the explanation bounded and free of hidden content. Recheck both weak topical matches and near-identical entity names.
- **`check51` → `a08`:** require both `--require` runtimes, exact frozen hashes, direct user-facing refusals and the numeric floors above. Preserve counts for both the default route and calibrated test. The numeric gate emits JSON before returning success or a quality failure; exit 75 means lock contention. Missing JSON leaves the test unmeasured. If G3 stays red, quarantine the experiment and block `a12` while independent work continues.

### 52 · Resolve a decision (§4)

- **`a09` → `freeze52`:** pin typed fields, visibility rules, authority policy, coverage proof and this truth table. Use fixed UTC instants and half-open validity intervals. All examples assume readable, current sources unless stated. Keep the general rule and personal register in distinct authorized scopes. Test a same-scope variant too.

| Controlled change to the workshop example | Required result for the project |
|---|---|
| Handbook: two hours. Request: six. Complete register with no grant. | `supported` two; no claim that the request was denied. |
| Same question, approved four-hour grant for project A, current time inside the window. | A gets four with approval and rule; B gets two with its own coverage proof. |
| Same reference on another setting or another project; six-hour claim privately accepted. | Neither supplies an exception. If identity is ambiguous, ask for clarification. |
| Valid time inside the grant, recorded time before approval, complete record at that earlier instant. | Two as known then. Move the recorded clock past approval: four. |
| Exact expiry, or effective authorized revocation targeting the grant; complete register. | Two. A later explicit replacement controls only its own interval. |
| Two active incompatible approvals without a valid replacement. | `contested`, both positions, no resolved value. |
| Forget the sole approval while a request remains, or interrupt sync. | `partial` with visible context. No inferred revocation or personalized fallback. No erased bytes after restart. |
| Hide the required proof with an output limit, filter, register overflow or permission change. | Withhold the value. Preserve access errors for forbidden explicit reads. Never reveal hidden records. |
| No relevant visible material. | `unknown`, `nothing_known`, no answer-bearing items. |

- **`a10` + `a11` → `a12`:** use `rules52` for authority, clocks and coverage and `fetch52` for references and excerpts. Those two branches can complete against the frozen contract before W51 passes. `a12` replays on reviewed W51 and owns the engine adapter, public core exports and development replay runner. Replay with changed permissions and a concurrent correction between lookup and response. `--split dev --ci` runs the entire deterministic development gate; require all truth-table and integrity checks and print each §8 rate with its denominator. Keep ordinary recall available when resolution is omitted.
- **`a13` → `check52` → `a14`:** `a13` owns the public transports, SDKs, chat, OpenAPI and interface tests. Freeze old/new client combinations. In addition to graph commands, run the authored CLI, core and wire suites explicitly. `a14` checks the actual returned quotes, signer, recorded clock and scope, including failures after packing. Development thresholds guide iteration; only sealed evidence can qualify wider use.

### 53 · Inspect and correct (§5)

- **`a15` → `freeze53`:** pin demo actors, mutation inputs, errors, request limits, locale keys, event order and independent failures. Include supported material that must survive a neighboring correction. **`a16`** connects the impact projection and peer tests to core, sync reads, server and shared API on W52. **`a17`** connects the table and focus tests to the Inspector. **`a18`** combines seeds, locale catalogs and walkthrough docs in a standalone showcase handler. `a17` and `a18` may use contract fixtures until `a19` wires the real surfaces.
- **`a19` → `check53` → `a20`:** integrate translations and UI wiring on the assembled scratch copy. Prove select, inspect, preview, cancel, authorized commit, failed stale submit, first fresh read with repair paused, restart and peer reconnect. Test focus order and stale responses after a scope switch in both languages. Record network requests and the real browser or simulation used. `a20` reviews keyboard completion and the limits of every remote deletion statement. Human studies stay pending until actually conducted.

### 54 · Continue a task (§6)

- **`p54-turn` → `freeze54`:** pin the lifecycle, recipient, deduplication key, acknowledgment, revision, retention and compatibility fixtures. Dispatch `a22`, `a23` and `a24` as their individual joins complete, using the frozen transport. `a25` starts after `p54-archive` independently. Verify reversible staging and replay before allowing apply; retain preview alone if needed.
- **`a21` → `inputs54` → `bind54`:** once W53 and the cursor helper are ready, `a21` replays the controls and owns shared types, persistence, SDK and daemon changes. Prove crash consistency and recovery on a disposable copy. `bind54` then connects the independently built Pi, Hermes, warnings and archive branches to the actual implementation, including CLI registration and the bidirectional end-to-end tests.
- **`check54` → `a26`:** run both client directions with a crash after delivery, repeated turn, changed payload under the old ID, expired grant, correction during compaction, erased source, changed recipient access and an offline interval. Verify one effect per turn, at most one relevant warning per revision and action in a session, no reused authority and no mutation on read. Replay the enabled archive operations twice and reconcile counts and omissions. `a26` reviews these receipts against the frozen contract.

### 55 · Measure task outcomes (§§7–8)

- **`a27`**, **`a28`** and **`a29`** build the paired task harness, `decision-cost.ts --local` and reproduction bundle respectively on W50 once their inputs arrive. **`a30`** independently replays W54 in a clean environment using the study protocol. **`bind55`** owns final `--tasks` registration and connection of all harnesses to W54. Keep their output directories separate.
- Freeze a routine workload and a separate hard-question workload. Compare identical output budgets with merged top five, a fixed allocation control, top twenty candidates repacked to five, targeted follow-up and full resolution. Use `k=5`, a 4,096-token request and a common measured reader limit for that comparison. Report a deeper output budget separately. Record which missing sources were recovered, which were displaced, and whether each required span reached the reader. Evaluate incremental cost at a fixed ingest/query ratio. Label CPU, dense and deep routes individually. Leave unavailable arms open.
- For intervention trials run the same support and maintenance tasks from clean state in each arm. Count a first-attempt success only when the first proposed action meets the independent task rubric with the permitted evidence. Measure stale actions per eligible changed-decision task, including prevented and missed interventions. Define success for tasks requiring safe refusal before the trial. Pair by task ID, vary arm order deterministically and isolate sessions to prevent carryover. Separate scripted local behavior, actual agent outcomes and participant observations.
- **`check55` → `a31` + `a32` → `reviews55`:** `a31` audits the methods and `a32` audits integrity and compatibility. Each must clear the same digest. Give each scorecard row an owner, artifact, denominator, interval, outcome (`pass`, `fail`, `unmeasured`) and allowed claim. Record any external prerequisites and a bounded reproduction command. No public leadership claim from development cases or an internal rerun.

## Integration, rollback and handoff

1. `integrate` is the sole writer to the local product tree. Require the selected seal and every predecessor. Recheck base and user-owned files. Apply the exact reviewed patch sequence only to unchanged paths. Include new files in the inventory and compare all changed bytes against the seal. Record the integration receipt and checkpoint separately. Stop on drift. Preserve other work and every prior failure report.
2. `gates` runs the selected `checkNN` commands again plus all named acceptance cases, `git diff --check`, `bun run typecheck`, `bun run test:ts`, `bun run test:py`, `bun run test:e2e`, tarball smoke and docs validation under graph limits. Use unique output paths for each replay. Run suites that rewrite fixtures in a disposable copy verified byte-for-byte against the integrated input, including new files. In particular `test:ts` regenerates reports under `demos/multimodal-vl-recall`, `demos/pi-institutional-swarm` and `evals/live-benchmark`. Keep test-generated reports out of the product diff. Verify the installed workflow on both runtimes. If the verified ladder changes, require matching skill content and a rebuilt manifest. No new canonical scores from this local run.
3. **Rollback:** stop on a disclosure, unverified grant, stale actionable output, failed integrity check or unearned default change. Quarantine the candidate and preserve the failing receipt. Revert only owned changes whose bytes still match; never reset the user's tree. Reopen a disposable copy with the previous binary. Preserve tombstones and newer writes. Disable unqualified resolution, warnings and archive apply at their entry points. Never fall back to stale decisions. Any persistent schema change needs an explicit compatibility and rollback rehearsal before integration.
4. **Separate qualification:** the local result can establish deterministic behavior and reproducibility. Broader promotion needs independently held tasks, a fixed reader and calibrated grading, full external protocols, real assistive-technology review, the participant study and independent reproduction per §8. Freeze costs and permissions before each. Missing evidence keeps its claim open. Report failures and affected user journeys alongside improvements.
5. `handoff` reports the selected target, integrated digest, completed assignments, actual peak concurrency and model, idle capacity with reasons, tests and limits, unavailable qualifications, rollback path and next action. Validate run records, stop owned process groups, check listeners and remove only disposable copies after verifying saved patches and receipts. Do not publish, deploy, commit, push or edit the changelog.

## Fresh-session prompt

```text
Implement Cortex Waves 50–55 on this VM in cortex-app, target=55. Read AGENTS.md → CLAUDE.md → docs/v2/00-INDEX.md, the relevant docs/engineering guides and .cortex/checkpoint.md. Read docs/v2/23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md and plans/2026-12-23-trustworthy-answers.md. Reconcile HEAD and user work. Validate plans/2026-12-23-trustworthy-answers.graph.json and run the graph runner's plan command with --harness opencode. Verify any saved run before resuming. Otherwise provision locked dependencies and execute preflight and baseline.

You are the separate coordinator. Use all 32 concurrent litellm/ds41-flash-local slots. After baseline launch the graph's 32 initial_dispatch assignments in parallel across all six waves. Refill immediately on every completion from ready_queue and newly eligible work until all 68 assignments, including seven independent reviews, are complete. Enforce 32 active children globally, including retries. Record actual concurrency and blockers. The graph runner validates, plans and joins; you perform scheduling, dispatch and checks. Use private scratch copies, one integration writer, bounded commands and heavy.lock for expensive checks.

Build independent work in parallel on frozen inputs. Replay on reviewed parents and accept cumulative results in W50–55 order. Preserve failures and positive controls, check G3 metrics directly and run the specified integration gates. Keep zero-key operation, signed evidence, scoped writes, current authorization, two clocks, explicit approvals, correction and erasure guarantees and eight MCP tools. Checkpoint every node. Continue independent work when blocked and report a precise resume point for unresolved dependencies. Distinguish measured outcomes from pending qualifications. No commits, pushes, changelog, publication, deployment, private data or live product providers. Begin now.
```
