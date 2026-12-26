# Cortex execution plan · Correction-aware agents · Waves 73–82

**Draft for review · 26 December 2026 · NOT STARTED.** [Spec 26](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md) · [320 assignments](2026-12-26-correction-aware-agents.slots.md) · [Machine-readable graph](2026-12-26-correction-aware-agents.graph.json) · [Execution rules](../docs/engineering/EXECUTION-GRAPHS.md) · [Checkpoint](../.cortex/checkpoint.md)

**Start condition:** a new explicit instruction to execute this packet. Prior approvals, an existing dirty checkout, static graph validation and a session restart do not satisfy `approval`. Until then there are no leases, snapshots, campaign run, implementation, agent dispatches or benchmark runs. The instructions below are for the future coordinator.

**First milestone:** after a decision is revoked and the process is killed, an installed agent changes the affected file, cites the rule and revocation, and preserves a second valid exception. The release criterion for an improvement is the [independently scored first action](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md#5-experiment-and-decision-rules), not a helper test. The whole campaign stays local and uncommitted. No push, tag, release, deployment, external submission, changelog edits, credentialed service, paid evaluation or participant study is authorized by this plan.

## 1. Schedule and responsibility

**Give every wave the full pool of 32 concurrent `litellm/ds41-flash-local` subagents** (DeepSeek 4.1 Flash 1214). Start 32 on Wave 73 alone. Reuse slots 01–32 on 74, then on every successive wave through 82. The coordinator is outside the pool and owns the journal, heavy-command queue and sole live writer `integrate`. Binders, reviewers, repairs and any reader agents draw from the same 32, never a second pool. No nested delegation or silent model substitution.

| Wave | Deliverable | Parallel workers | Release after | Scratch owner → independent reviewer |
|---|---|---:|---|---|
| 73 | Raw-linked verifier, independent oracle and executable action lab | **32** | `baseline` | `bind73` → `review73` |
| 74 | Quote-preserving finalizer and complete learning/correction loop | **32** | `seal73` | `bind74` → `review74` |
| 75 | Installed clients, consent, discovery and first-action pilot | **32** | `seal74` | `bind75` → `review75` |
| 76 | Three-way evidence sufficiency | **32** | `seal75` | `bind76` → `review76` |
| 77 | Revision-bound documents and source freshness | **32** | `seal76` | `bind77` → `review77` |
| 78 | Production graph controls and selective traversal | **32** | `seal77` | `bind78` → `review78` |
| 79 | Matched-pool long-query reranking | **32** | `seal78` | `bind79` → `review79` |
| 80 | Cold, warm, filtered and post-write scale | **32** | `seal79` | `bind80` → `review80` |
| 81 | Procedure applicability, measured benefit and retirement | **32** | `seal80` | `bind81` → `review81` |
| 82 | Qualification, package verification, rollback and handoff | **32** | `seal81` + `replay` | `bind82` → `methods82` + `integrity82` |
| **10 waves** | **8 workstreams × 4 distinct roles per wave** | **320 assignments** | **32 peak** | **10 binders + 11 reviewers** |

There are **341 scheduled child assignments** before bounded refill work, retries or reader trials. Only `p73-01`…`p73-32` are in the first dispatch. Each `openNN` releases 32 sibling nodes with **no dependencies on one another**. The [wave matrix](2026-12-26-correction-aware-agents.slots.md) gives each a concrete deliverable. The graph's `wave_dispatch` maps these groups to their release and join nodes. Dependencies, not wall time or a fixed allocation across waves, determine the next group.

`approval → preflight → baseline` precedes `open73`. Run `replay` after `seal73` alongside light work, under the same heavy lock. The cycle is `openNN → 32 workers → inputsNN → bindNN → checkNN → reviewNN → sealNN`. For 76–81 insert `measureNN` **after** the 32-way join and before selection in `bindNN`. For 82, prepare the independent verification tools and controls in parallel, assemble, check, freeze, qualify, then require both independent verdicts before sealing. The graph runner validates and joins; the coordinator enforces dispatch, prerequisites, caps and authorization.

## 2. Prepare once after explicit go

1. Read `CLAUDE.md`, the v2 index, the applicable [method](../docs/engineering/ENGINEERING-METHOD.md), [obligations](../docs/engineering/ARCHITECTURE-CONTRACT.md), [evaluation](../docs/engineering/EVALUATION-STATS.md) and graph guides, the root checkpoint, spec 26 and this plan. Verify the authorization references this packet. Reconcile any matching active run before creating a unique run directory. Never overwrite previous campaign artifacts.
2. Under an exclusive coordinator lock, record the mandate, packet and graph hashes, revision, worktree inventory including **untracked** source files, input exclusions and owned paths. Save immutable sources outside the live checkout. Exclude secrets, live stores, dependencies, caches, temporary files and mutable run logs from the product digest; separately hash the lockfile, model/data manifests, evaluator and plan. Preserve staged, unstaged and unrelated bytes. No checkout reset, stash, synthetic commit or shared worktree edits.
3. Verify the exact worker model, independent context, isolated scratch directories, cancellation and process-group cleanup, Python ≥3.11, Bun ≥1.4, Node ≥22, locked dependencies, `flock`, timeouts, available disk/RAM and host load. Freeze resource limits, approved local readers, maximum calls/tokens, data licenses and runtimes. No network fetch or use of user stores. Allocate temporary homes per process. If an essential capability is unavailable stop before mutation; mark other unavailable research tracks unmeasured. Rehearse interrupted lease recovery on disposable state.
4. Freeze the relevant [spec gates](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md#5-experiment-and-decision-rules), branch file ownership and data interfaces: per-item run rows, actions and final state, `(scope, evidence, revision, span)` proof, visible packet and decision, invalidation events, trace stage counters and review verdict. Separate development access from independent confirmation custody. Baseline ordinary installed behavior including missing proof, visibility and client differences **before** any fixes. A faithfully captured failure is a baseline observation, not a pass for the product.

### Fixed references

| Ref | Identity and purpose |
|---|---|
| `B0` | Unmodified 2.2.0 commit `a0f4b523ce9139043afa1d9fb5f58bc741f9f47f`. Cumulative reference. |
| `B1` | Archived pre-63 tree `438e5423…` (snapshot commit `9cc7e2c4…`). Resolve the full digest from the retained snapshot; do not substitute the earlier pre-fix `b66fbac3…` candidate. |
| `S72` | Archived candidate tree `6c66db58ab4809d3372252ab55e2a5ab6f1ede5c`. Rerun mixed-tree results here. Measure the earlier campaign as `S72 − B1`. |
| `S0` | Exact integrated, uncommitted launch snapshot, including skill and onboarding repairs. This is the Wave 73 base and primary incremental product control. Later waves use their preceding seal. It is neither `HEAD` nor `S72`. |
| `C` | Ordered replay of accepted patches on `S0`, frozen at `freeze82` with packed artifact hashes. Report `C − S0` and `C − B0` separately. |

Use one external-to-product evaluation driver, loading each reference through its own resolved entry points. Reject accidental imports from the live workspace or other arms. Freeze dataset/split/role hashes, environment, machine, seeds, order, argv, cache flags and raw per-query IDs. Unsupported features stay `unmeasured` on that reference. Missing historical bytes block their deltas. Report a local content-addressed snapshot honestly; never simulate clean-commit or outside-party qualification.

## 3. Full-width dispatch and continuous refill

The [slot matrix](2026-12-26-correction-aware-agents.slots.md) is the assignment sheet. Every `openNN` verifies its predecessor, fixes a common interface packet and creates 32 **distinct** scratch briefs. All 32 start together; none needs an answer from another lane. For example, on Wave 74, `p74-01` traces the existing binding, `p74-09` proposes a persistence patch, `p74-17` builds a two-parent consumer test and `p74-25` supplies a wrong-parent negative. The other seven workstreams run their own four roles simultaneously.

| Reusable lanes | Parallel responsibility | Required return under `attempts/<node>/<attempt>/` |
|---|---|---|
| 01–08 | Contracts, failure traces, comparison design and scope | `contract.json`: parent evidence, affected boundary, expected effect, falsifier and assumptions |
| 09–16 | Implementation or evaluation tooling for one workstream each | `proposal.json` plus a hashed patch and integration notes, or a justified no-change disposition |
| 17–24 | Consumer-side positive controls, independent of implementation | `positive.json`: reproducible case, expected observable and consumer test artifact |
| 25–32 | Negative controls, counterfactuals, rollback and failure detection | `negative.json`: deliberate defect or perturbation, expected rejection and control artifact |

`openNN` assigns per-file allowlists and node-specific test paths; an area name never grants the whole directory. Shared registration, migrations, common schemas, barrels, `engine.ts`, `server.ts`, `commands.ts`, `installer.ts`, shared fixtures and generated outputs belong to the **current binder only**. No product author receives confirmation labels. For 82 the second column prepares **verification tooling**, never changes candidate behavior. Examples of implementation anchors:

| Wave | Existing owners to extend or exercise |
|---|---|
| 73 | `evals/reproduce/src/p63-{bundle-generator,threshold-verifier}.ts`, `evals/decision-support/src/p63-real-agent-eval.ts`, `evals/lib/stats.py` |
| 74 | `packages/core/src/` finalizer, grounded packet, session capture, consolidation, living pages, overlay, revision cache and handoff protocol; `evals/conformance` |
| 75 | `packages/mcp/src/{handlers,p64-schema-compact}.ts`, CLI, both SDKs, Pi/Hermes adapters, `apps/inspector`, `apps/skills-portal`, `evals/agent-self-setup` |
| 76–77 | `p63-lme-qa.ts`, core sufficiency and `evidence-locator.ts`, `packages/parsers/src/p69-doc-structure.ts`, `packages/connectors/src/p70-source-freshness.ts` |
| 78–79 | `evals/graph-quality`, production graph path, window ranker and forest, adaptive router, `evals/external-bench/src/p63-beir-transfer.ts` |
| 80–82 | `evals/ops-scale-bench`, `p70-memory-fts.ts`, `p70-scale-fastpath.ts`, procedure lifecycle, evaluation replay, packaging and notices |

**Continuous refill.** On every completion, account for its result, release the lease and fill the free slot immediately from eligible work. Do not wait for a full batch to finish before refilling. Priority: blocking repair → ready binder or independent review → outstanding primary lane → a fresh worker challenging a completed lane in a different workstream → next-wave read-only preparation. Finish or cancel preparation before opening the next 32-way group. The logical lane stays attached to its evidence even if another physical slot takes a retry.

Example: when 12 of Wave 74's workers finish, use their slots for up to 12 independent challenges while the other 20 finish. As soon as the 32 required results are accepted, give one slot to `bind74` and use up to 31 for remaining checks or read-only Wave 75 preparation. After `seal74`, all 32 slots open for Wave 75 on the newly verified bytes. Reserve a ready binder or reviewer slot before further refill work.

- A challenge gets a distinct question (e.g. reproduce a returned counterexample on a second supported client). At most one per primary lane; return a separate finding against the original digest. A blocking finding follows its target into review. Never substitute a challenge for a required result or approve one's own work.
- During binding or review use spare capacity for the next wave's **read-only** dependency maps, fixture inventories, check design or resource estimates, at most one preparation per next-wave lane. Validate these against the incoming seal. Preparation cannot view confirmation cases, edit code, reserve next-wave slots or satisfy its actual assignments. At the end of 82 use only pending verification and handoff work.
- Refill tasks have unique IDs, separate leases and logs, no retries, ≤20 steps, ≤12,000 carried tokens and ≤900 seconds within the shared campaign budget. They are conditional, outside the 341 mandatory assignments. Stop issuing them as soon as the dependent gate is ready. Cap all active work at 32, including uncertain leases. Record actual utilization and why any slot was idle (dependency, quiet timing window, resource limit or no useful work). One live writer and one heavy-command lock remain mandatory.

## 4. Binding, parent measurements and acceptance

**73.** Bind the five-root adapter, meter, split custodian interface, executor, grader and independent verifier into the current evaluation tools. Freeze the scorer and disjoint task manifests after deliberately broken controls fail and positive controls pass. Prove that the harness does not substitute the expected answer or first-ranked ID. The custodian keeps hidden data outside author snapshots. `replay` then re-measures B0/B1/S72/S0 as a diagnostic, separately from final qualification. A faithful negative historical result is acceptable; missing required raw material blocks its comparison. Never reclassify an earlier spec using only the later thresholds.

**74.** Binder owns the return-path inventory, write bindings and schema compatibility, including `why`, the existing resolution path and normal non-decomposer reads. Attach the living-block dependency check at read time without hidden writes. Run the example in spec 26 §1 on a real store with the worker stopped, then resumed. Remove the new binding to demonstrate the checker fails. A standalone helper test cannot seal this wave.

**75.** Binder connects the CLI and daemon, dispatches through the same canonical handlers, wires the real Inspector mount, installer and harnesses, and updates only stale skill guidance. Exercise package install → target → first citation → compact → restart → repair/revoke. Verify grants and the actual persisted effects of consent choices at the host boundary. Run the 1,512-cell development design in spec 26 §5 with an approved local reader. If unavailable, retain substrate evidence, report the missing reader and block agent-effect claims. Distinguish executable controls, simulated host, real host and actual model throughout. Stop before any default rollout on inconclusive evidence.

**76–81.** Each wave's 32 workers prepare isolated variants, diagnostics and independent controls. `openNN` freezes the observed parent trace and decision rule. After `inputsNN`, the coordinator applies only the evaluation overlay to a disposable parent copy for `measureNN`. Before selecting any product variant, record the loss mechanism, affected population, competing explanation and cost cap. If the evidence does not justify a change, retain the parent and document the rejection.

| Parent and diagnostic | Selection across the full 32-lane wave | Binder and independent proof |
|---|---|---|
| `seal75` → `measure76`: localize lost facts | Compare answer, clarify and abstain at the visible packet boundary | `bind76` connects the finalizer and clients. Pair raw and post-filter coverage, control for set size and stress both clocks. |
| `seal76` → `measure77`: trace file and connector revision loss | Select parser, locator and change-classification paths | `bind77` connects write-time provenance and read-time verification. Replay movement, changes, partial sweep, deletion and rebuild through an installed client. |
| `seal77` → `measure78`: compare production graph vs capped text | Test typed constraints, recovery, atomic proof cost and component removals | `bind78` owns engine switches, deadline and telemetry. Require graph-off, same-pool, shuffled and removed-edge results. |
| `seal78` → `measure79`: separate top-100 misses from poor ordering | Select pooling, reranking, routing and compression tradeoffs | `bind79` connects the cheapest supported variant. Reserve fresh external corpora for qualification. |
| `seal79` → `measure80`: five-run profiles across scale cutoffs | Compare scoped shortlist, exact rescoring, epochs and write-path invalidation | `bind80` tests each change alone and together against the exact filtered baseline. Verify contention, cancellation and read-only isolation. |
| `seal80` → `measure81`: audit eligible outcomes and correlation | Evaluate guidance with and without the proposed procedure, drift and retirement | `bind81` runs reversible shadow comparisons. Without enough independent outcomes, retain only evaluation tooling. |

**82.** Assemble the smallest surviving configuration on `seal81`, including release-neutral docs, notices, model lock and all verification drivers. `check82` runs pre-freeze gates and the rollback rehearsal. `freeze82` hashes the exact candidate before opening held-out cases. `qualify` performs matched final runs, not a merge of earlier summary files. `methods82` independently recomputes the claims; `integrity82` independently verifies installed behavior, data isolation, licensing, withdrawal and rollback. Require both on the same digest and zero unresolved blockers. `seal82` pins exactly those bytes. No post-qualification binder edits.

## 5. Dispatch, evidence and stop rules

- **One live writer.** A branch gets the exact parent digest, assigned paths, visible development data, interface examples, prohibitions, controls, deadline and output contract. It works only in its own local scratch copy. Return the §3 artifact. For any proposed change include a binary-safe patch including new files, test-only component, changed-path inventory, assumptions, predicted failure and local checks. Never apply a child patch to the live tree. `bindNN` alone assembles the candidate on a separate copy of the preceding seal (S0 for 73). Verify digests and `git apply --check` against the declared base and cumulative target. Return conflicts to the owner. No silent overwrite or cherry-picking partial results.
- **Evidence before credit.** The coordinator runs the test-only change on the parent, the selected patch on scratch and a disabled/broken control. Require installed-entry trace, stage hit, rendered artifact, verified downstream effect and negative control for every new default. Check the surviving old behavior after rollback. A different fresh reviewer receives the actual files, raw evidence and unresolved questions. No self-review, author-run acceptance gate or implementation access to held-out answers. Independent context on this machine is not outside reproduction.
- **Bounds.** Use graph node ceilings for each attempt. One repair at most where `retry_cap: 1`; never recycle an exhausted budget under a new session. No confirmation retries for performance. For 76–81 allow at most three predeclared development configurations per hypothesis inside the node budget, including leave-one-out controls. Stop at two consecutive rounds with <0.3 points quality improvement and <5% cost improvement, or earlier on integrity loss. Reject failed or inconclusive variations and remove their paths. An early negative can be sealed only as a measured rejection with the reviewed parent retained and rechecked. Missing mandatory evidence remains blocked. Stop at the authorized total time, tokens, storage or model-call cap, whichever comes first.
- **Capacity.** Count reserved, running, uncertain and cancelling leases toward 32 until conclusively released. Follow §3 on every completion. Evaluation reader trials draw from the same pool if dispatched as agents; no overlap with timed measurements. Record peak actual concurrency. Only an explicit resource decision permits optional larger local runs. Never launch 32 simultaneous suites or stores.
- **Joins.** Require all incoming dependencies and exact input digests, not merely a path in the graph. A join advances only with runner decision `SATISFIED`, every listed result explicitly `succeeded`, no open conflicts and reviewed evidence. Never use `not_applicable`, a timeout or a skipped branch as success. The clock starts when the join's prerequisites have been dispatched, not on campaign creation. Persist failed checks even when a later attempt passes. On failure checkpoint the owner and next recovery action; invalidate descendants when input, permission, scorer or candidate bytes change.

### Command and artifact contract

After authorization only, set `GRAPH` to this packet's graph, `RUN` to an absolute `.cortex/runs/<unique-id>` and `STATE` to a private, persistent scratch root outside Git. Use `OUT=$RUN/attempts/<node>/<attempt>` per invocation group. Gate receipts record exact argument arrays, cwd, versions, sanitized environment, CPU/RAM, cache state, input/output digests, exit codes, skipped items and reasons. No real host profiles, raw transcripts, secrets or sensitive source text in shared receipts.

`bind73` supplies a versioned **command registry** in `commands.json` for every `measureNN`, `checkNN`, `replay`, `qualify` and `gates` node. Use existing runners where available; register new action and instrumented comparison drivers as deliverables, not assumed commands. Freeze each instrument and threshold before judging its candidate. Record per-track scratch roots, reference bindings, count reconciliation, cache policy, enabled controls, exact output location, expected exits and time limits. Missing entry, unavailable required role or accidental shared package resolution blocks that track. No hand-edited scorecard is a substitute for raw rows.

Run one heavy command at a time through the shared lock. Use `flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 <seconds> <argv…>` around each command, never around a nested lock. Lock contention (75) returns to the queue without a score. Include a bounded wait in the node budget. Cap suites at 900 s each, ordinary smokes at 300 s, ladder at 7,200 s and large external-data or scale runs at 14,400 s per invocation, always within the remaining node and campaign budget. Cancel and reap the whole process group before removing scratch directories. No other load during latency runs.

| Stage | Required coordinator checks, on the named bytes |
|---|---|
| Each `checkNN` | Registry-selected positive/negative cases and ablations, whole-workspace typecheck for TS changes, affected package suites, old-store reopen, read-only counts and surface parity as applicable. Attach a [slice record](../docs/engineering/SLICE-RECORD.md) and a replacement survival pack for any retired owner. |
| `replay` | Keep current-verifier historical diagnostics separate from original policy. Reconstruct full BEIR and 500-question memory results, A/B/C live local configurations and untouched default abstention on matched inputs. Record unavailable historical arms. Never tune on sealed data. |
| `check82` and `gates` | `git diff --check`; `bun --no-env-file run typecheck`, `test:ts`, `test:py`, `test:e2e`, `test:hermes-onboarding`; registered new suites; `bun --no-env-file run scripts/release/quickstart-smoke.ts --require`, `scripts/release/pack-and-smoke.ts`, `scripts/release/p71-license-audit.ts --json` (same Bun prefix); `node apps/skills-portal/scripts/build-manifest.mjs --check`, `node apps/docs/scripts/check-receipt-parity.mjs --strict`, `node apps/docs/scripts/validate-docs.mjs` and both corresponding `node --test` suites. Run artifact-generating checks on an exact disposable copy and verify no source drift. |
| `qualify` | Identical frozen driver on B0/B1/S72/S0/C; only relevant available arms for each reference. Run confirmation, graph controls, 10k/60k scale and verifier on C. Rerun controls in matched blocks. Preserve denied, censored and non-fitting cases. Distinguish local A/B/C from separately permitted live D, authored from external, strict emptiness from reader accuracy and evidence integrity from numeric pass. |
| `seal82` and `gates` | Regenerate from raw artifacts, run both verifier modes below, independently recompute digests and decisive paired bounds, and compare packed and live bytes to `freeze82`. Report each target under its own contract. A verifier mismatch blocks; no edited threshold or dropped required row. |

```sh
# Future coordinator commands, from the frozen evaluator with the approved registry and lock wrapper.
python3 -m ops.execution.graph_runner validate "$GRAPH" --run "$RUN"
python3 -m ops.execution.graph_runner join "$GRAPH" "$JOIN_ID" --results "$RUN" --json
bun --no-env-file run evals/reproduce/src/verify-qualification.ts "$BUNDLE" --json
bun --no-env-file run evals/reproduce/src/verify-qualification.ts "$BUNDLE" --json --thresholds --expected-tree "$SEALED_DIGEST"
```

`SEALED_DIGEST` must come from an independent traversal of the frozen input, not from the bundle under test. A required metric missing, no paired bounds for a paired claim, degraded route, edited artifact or missed mandatory threshold blocks its promotion. For a local engineering handoff, allow only claims predeclared as in scope and verified from raw evidence. Keep unavailable optional arms visible as unmeasured and broad qualification false. Missing local reader, fresh data, native host, hardware or outside credentials does not authorize substitutions. External reproduction, live provider work and participant trials require separate authorization. The published four-tier ladder stays on its own model/receipt basis; any later approved change requires coordinated skill and manifest parity.

## 6. Recovery and handoff

**Durable state after go:** one coordinator owns `$RUN/run.json`, packet copy including matrix and graph, `opening.json`, `ownership.json`, `controls.json`, `commands.json`, `briefs/<wave>.json`, append-only `events.jsonl`, atomic `queue.json`, `<node>.result.json`, `attempts/`, `seals/` and `checkpoint.md`. Follow [`cortex/node-result@1`](../ops/execution/schemas/node-result.schema.json) and [`cortex/run-record@1`](../ops/execution/schemas/run-record.schema.json). Keep session handles and full scratch paths private. Hash artifacts and preserve prior attempts. The journal records wave, logical lane, physical slot, lease ID, attempt, state, model, role, parent, deadline, actual usage, event sequence and output digest. A seal includes patch order, selected/rejected behavior, evidence, checks, independent verdict and rollback recipe.

Checkpoint before dispatch, after every completion, around heavy commands and at each seal. At 60,000 carried tokens or the host's lower limit, hand off with exactly one next action. On resume, verify the existing authorization, run/graph identity, current coordinator lock and last good digest. Rebuild the queue from the journal, reconcile completed disk artifacts and uncertain leases, and preserve outstanding budgets. Do not re-dispatch duplicates, revive a closed campaign, infer permission from an old summary or restart a partially exposed holdout. Rehearse restoration after reservation, patch delivery, and seal-before-integration.

`integrate` is the only live product writer. Compare the current checkout with S0 including untracked paths and the index. On new user changes, stop and reconcile; never reset another writer's work. Apply only the reviewed delta once, verify bytes, then run `gates`. On failure isolate the affected delta and verify the inverse on scratch before any rollback; preserve user changes, tombstones and later evidence. Do not restore an old database over a live one. Block if safe reversal is uncertain.

`handoff` reports per-wave accepted and rejected changes, actual peak slots and budgets, first-action counts, supported claims and unmeasured limits, all gate exits, artifact paths and remaining blockers. Verify owned processes and listening sockets are gone (`ps -eo pid,etimes,pcpu,args`, `ss -ltnp`). Close only the approved scope; otherwise record the exact blocked node, missing resource and next action. No commit, push, tag, publication, deployment or changelog work follows automatically.
