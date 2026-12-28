# Cortex execution plan · Continuous learning · Waves 89–98

**Proposed · 28 December 2026 · implementation not started.** [Spec 27](../docs/v2/27-CONTINUOUS-LEARNING.md) · [Assignment matrix](2026-12-28-continuous-learning.slots.md) · [Execution graph](2026-12-28-continuous-learning.graph.json) · [Graph contract](../docs/engineering/EXECUTION-GRAPHS.md)

**First deliverable:** in a disposable installation, save one authorized event, interrupt processing, resume with another worker, inspect a maintained section, add a new exception, and get the right cited answer in a fresh session. No manual consolidation call, network request, stale hint or unrelated page text. Capture the trace from the installed entry point through the final client output. This is the first milestone at `seal93`; the remaining work measures whether richer assistance improves actual decisions.

`approval` requires an instruction to execute this plan. Static analysis, the diagnostic below and validation of the graph do not authorize the implementation run. The default handoff is local and uncommitted. Publication, paid inference, external data transfer and participant studies need separate scope. Use only disposable stores and authorized local models/data.

## 1. Order of work

The [spec](../docs/v2/27-CONTINUOUS-LEARNING.md#4-how-an-improvement-earns-its-place) owns product thresholds (G0–G7). Each wave starts from the preceding sealed bytes, not a moving checkout. G0 applies to every enabled route. Build the [minimum installed contract](../docs/v2/27-CONTINUOUS-LEARNING.md#minimum-installed-contract) through Core, one installed HTTP client and the local CLI first. Wave 96 broadens it to the full client matrix.

| Wave | Owner and change boundary | What must be demonstrated before the seal |
|---|---|---|
| **89 · Measure** | Evaluation owner: `evals/{reproduce,external-bench,decision-support}`, `evals/lib/stats.py`, `evals/e2e` | Reproduce the three observations below on the launch snapshot. Freeze case manifests, independently authored outcomes, receipt validator and runnable commands. Reject a deliberately wrong answer with good retrieval, an incomplete receipt, a stale handoff and a disguised ID hint. No product changes. |
| **90 · Recover work** | Storage + worker: `packages/core/src/{gateway,engine,types,p60-brief-refresh}.ts`, `packages/worker/src/worker.ts`, CLI jobs | G1 lease half. Kill before/after claim, proposal, publication and acknowledgment. Reclaim once, then race a same-principal late result. Verify state **and** signed effects. Drain fairly, expose failures, exercise the old client and roll back migration. |
| **91 · Admit once** | Identity + ingestion: `continuity{,-contract}.ts`, `p65-session-capture.ts`, `p74-consented-capture.ts`, `packages/{feeders,connectors}`, MCP scope handler | G1 event half. Staging, signed promotion and work intent have distinct receipts. Reopen and replay; revoke in flight. Inspect persisted rows and a recording model stub. Demonstrate skipped file versus confirmed deletion. Verify profile preview and audited effective policy after reopen. |
| **92 · Maintain a question** | Derivation owner: `knowledge-pages.ts`, `p60-brief-refresh.ts`, `p65-{consolidation,living-pages,curation-overlay}.ts`, `p74-{governed-consolidation,living-recall}.ts`, pages routes | G2. Create the question once via installed client; insert ordinary, unrelated, new exception, conflicting and withdrawn inputs. Pause repair and read between each change. Exercise a no-op, changed selector, stale preview and competing manual edit. Prove incremental/full equivalence and untouched-section identity. |
| **93 · Deliver the proof** | Retrieval owner: `source-filter.ts`, `multi-scope.ts`, `temporal*.ts`, `p74-{quote-binding,unified-finalizer}.ts`, `excerpt.ts`, SDK `facade.ts` | G2 + deterministic G3. Show a clock-by-clock, scope-by-scope proof for the development story at the installed client. Test exact-fit and one-short envelopes, `evidenceOnly`, no hit, compact transport, unknown selector, multi-parent and multi-span. Validate the first milestone through a real restart. |
| **94 · Answer** | Client owner: SDK `resolution.ts`, Python client, `p84-sufficiency-verifier.ts`, demo `researcher.ts`, `evals/external-bench/src/p63-lme-qa.ts` | Complete G3 + G4. Compare fixed-pool raw and verified contexts, then allow bounded follow-ups. Verify cost, grounded output, no-progress stop, deadline and model-unavailable fallback. A missing calibrated grader blocks answer promotion; keep the extractive workflow. |
| **95 · Learn safely** | Practice owner: `p74-preaction-revalidate.ts`, `p81-*`, `q54-feedback.ts`, `p65-curation-overlay.ts`, watch handlers and installed hooks | G5. Run multiple true sessions: receive a warning, act, submit an authorized outcome, change preconditions, retire and attempt reuse. Bind action to exact version and inspect resulting state. Record shadow decisions separately from user-visible advice. |
| **96 · Install and inspect** | Integrations owner: `packages/{sdk,sdk-python,mcp,cli,adapters}`, `apps/{inspector,docs,skills-portal}` | G6. Complete the journey on clean packaged hosts. Count positive and quiet turns, tool errors, valid proofs and actual first actions. Show the same decision via the Inspector and after uninstall/reinstall. Old endpoint and canceled stream must fail closed. |
| **97 · Operate under change** | Operations owner: `evals/ops-scale-bench`, `ops/recovery`, `packages/sync`, `daemon-jobs.ts`, Core vector/FTS, scope epochs | G7. Measure the full loop under writes, restarts, backlog, deletion, scope changes and restore. Compare same-process and other-process changes. Demonstrate safe rollback with a pending job and current rejection ledger. Report unavailable stress hardware separately. |
| **98 · Qualify** | Independent verification: `evals/reproduce`, `scripts/release`, mounted product checks | Freeze candidate and evaluator, open confirmation once, recompute the primary and every claimed floor from raw rows. Independent methods and integrity reviews on the same digest. Verify byte-identical integration and full gates. No product tuning here. |

**Pace:** work-order durability, signed identity, migration and tool schemas are slow; demand old/new read/write compatibility and a retained survival pack. Retrieval, policy and adapter changes are shared and need installed parity. Hints, rendering and ranking constants are fast and reversible. A new long-lived table, mandatory service, protocol or distributed write owner reopens the architecture decision before work proceeds.

**Decision points.** At 93 require the deterministic integrity, filter, budget, citation and withdrawal controls; report the full retrieval curve there. At 94 require the G3 numeric floors to change the default verifier and G4 to enable synthesis. At 95 require G5 to interrupt a user. Leave a failed optional feature off, recheck the retained path and continue only where downstream gates remain meaningful. G6 and G7 gate claims for each host and operating envelope independently. At 98 identify which absolute targets are still open even if every retained change improved its local metric.

## 2. Replay the development observations

From the repository root with locked dependencies, run the following on the pinned base or a disposable copy. It uses generated local identities and a private temporary SQLite store. It prints observations, not a pass verdict. Re-run with `TMPDIR` pointing to a private scratch directory if required. Do not use a live daemon.

```sh
timeout -k 5 30 bun --no-env-file - <<'TS'
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID as scopeId, generateKeypair } from './packages/core/src/index.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const dir = mkdtempSync(join(tmpdir(), 'cortex-learning-'));
let time = 1700000000000;
const opts = { dbPath: join(dir, 'test.db'), now: () => time };
const a = generateKeypair('human:a','human'), b = generateKeypair('human:b','human');
let e = new CortexEngine(opts);
function status(fn) { try { return fn().status; } catch (err) { return err.code; } }
try {
  e.registerPrincipal(a); e.registerPrincipal(b);
  const {id} = e.createWorkOrder({scopeId,kind:'rebuild_summary',operation:{}},a);
  console.log('initial', e.claimWorkOrder(id,a,1000).status, status(()=>e.claimWorkOrder(id,b)));
  e.close(); time += 1001; e = new CortexEngine(opts);
  console.log('reopened',e.getWorkOrder(id).status,status(()=>e.claimWorkOrder(id,b)),status(()=>e.submitWorkOrder(id,a,{done:true})));
} finally { e.close(); rmSync(dir,{recursive:true,force:true}); }
time = 1700000000000;
e = new CortexEngine({now:()=>time});
try {
  e.registerPrincipal(a);
  const t = {sessionId:'session',turnIndex:1,role:'user',harnessId:'sample',content:'Dispatch uses the blue depot.',timestamp:time};
  for (const [consentGranted,turn] of [[false,t],[true,t],[true,t],[true,{...t,content:'Dispatch uses the green depot.'}]]) {
    const out = e.captureSessionTurns({scopeId,consentGranted,turns:[turn]});
    console.log('turn',out.code ?? [out.result.inserted,out.result.skipped],e.listEvidence(scopeId).length,e.listWorkOrders(scopeId).length);
  }
} finally { e.close(); }
e = new CortexEngine({now:()=>time});
try {
  e.registerPrincipal(a);
  for (const [topic,content] of [['dispatch','Dispatch routes parcels through the blue depot.'],['catering','Catering serves lunch at noon.']]) {
    const ev = await e.recordEvidence({scopeId,content},a);
    await e.assertBelief({scopeId,kind:'fact',claimKey:topic+'.rule',content,derivedFrom:[ev.id],quotes:[content],metadata:{livingTopic:topic,heading:topic}},a);
  }
  async function read(query) {
    const r=await e.recall({scopeId,query,k:1,maxTokens:256});
    console.log(query,r.status,r.items.length,r.livingBlocks?.activeBlocks.map(b=>b.heading) ?? []);
  }
  await read('Dispatch routes');
  console.log('observations',e.consolidateScopeObservations({scopeId}).observations.length);
  e.refreshLivingPage({scopeId,slug:'ops',title:'Operations',sourceRevision:'r1'});
  for (const q of ['Dispatch routes','Catering lunch','Theater schedules']) await read(q);
} finally { e.close(); }
TS
```

**Recorded base:** initial `claimed` then `work_order.already_claimed`; reopened `claimed`, `work_order.already_claimed`, `done`. Turn results `capture_consent_required`, `[1,0]`, `[0,1]`, `[1,0]`, always zero evidence and jobs. First lookup `ok`, one item, zero blocks. Two observations. After refresh both topics returned both blocks; the unrelated lookup returned `nothing_known`, zero items and both blocks. Extend the control at 89 with a second process and a full installed transport. A changed input at one index is a diagnostic of legacy identity, not a reason to auto-promote it.

## 3. Dispatch and custody

1. **Preflight.** Follow `CLAUDE.md` and the [method](../docs/engineering/ENGINEERING-METHOD.md). Verify mandate, exact graph/spec/assignment digests, harness capabilities, pinned worker, disk, memory, Bun, Node, Python, locks, offline dependencies and local data permissions. Create a unique ignored `.cortex/runs/<id>/` with graph copy, `run.json`, `checkpoint.md`, `commands.json`, `attempts/` and node results. Save an immutable input inventory including untracked product files, lockfile, staged and unstaged changes. Exclude stores, credentials, mutable logs, dependencies and caches. Keep author scratch and sealed cases outside the checkout. Never overwrite unrelated changes.
2. **Freeze references.** `R` is the 2.3.4 revision in spec §2. `S` is the exact launch snapshot, `P` the previous seal (`S` for 89), `C` the frozen final candidate. Use the same external driver and isolated dependency resolution for each. Report drift R→S separately. A historical reader without a capability remains unsupported. The primary decision uses S; attribute each incremental change to its actual P. Use the historical references in [plan 26](2026-12-26-correction-aware-agents.md#fixed-references) only for claims requiring them.
3. **One pool.** Reuse all **32** slots per wave, fresh `litellm/ds41-flash-local` (DeepSeek 4.1 Flash 1214) for every child. Coordinator outside the pool. No nested delegation, unrecorded fallback, self-review or shared writable checkout. Count pending, uncertain, canceling and running leases, binders, reviewers and agent readers toward the same ceiling. Hard-stop dispatch on unverified isolation or model drift. Parallelize lightweight work, serialize heavy work and keep timing runs quiet.
4. **One wave.** `openNN` freezes the parent, workstream interfaces, acceptance criteria, per-path scratch permissions and 32 independent briefs. `pNN-01…32` each deliver one cell from the [matrix](2026-12-28-continuous-learning.slots.md). `inputsNN` requires all 32. `measureNN` runs the test-only overlay against P and a deliberately broken control before `bindNN` selects changes. `bindNN` alone composes scratch patches, shared types, migrations, barrels, routes, engine and generated artifacts. `checkNN` exercises the integrated result and rollback. `reviewNN` is a fresh independent review; `sealNN` records accepted bytes and dispositions. Release the next wave only on a valid seal. For 98, measure the replay tools, bind verification inputs only, then `check98 → freeze98 → qualify → (methods98, integrity98) → reviews98 → seal98`.
5. **Refill on completion.** Release a slot only after capturing its result. Prioritize a failed required branch within cap, ready binder or review, outstanding assignments, one independent challenge per completed lane, then read-only preparation per next-wave lane. Challenge and preparation are conditional, at most one each per lane per wave, ≤12,000 tokens, 20 steps, 900 s, no retries. They cannot see held-out data, mutate the parent, count toward a join or substitute for a fresh dispatch. Reconcile new input digests before reuse. Record idle reasons and measured peak. No busywork during gates. Ten waves allocate **320 primary assignments, 10 binders and 11 reviews** before retries or supplemental work.
6. **One writer.** Branches return isolated, binary-safe patches including new files plus base digest and path inventory. Apply test-only changes first, `git apply --check` against the parent and cumulative scratch target. Conflicts go back to their owner. Only `integrate` may write the accepted delta to the live product paths after byte parity and a drift check. Run artifact-writing gates in an exact disposable copy. No post-freeze change inherits a verdict.

`graph_runner.py` reads files; it does not dispatch, enforce slot caps or verify every result field. The coordinator validates schema, filename, node, attempt, actual harness model, immutable parent and output hashes, all predecessor statuses and conflict resolution **in addition** to the runner. Accept only explicit `succeeded`, never `not_applicable`, expired, degraded or absent. Lease record: `(node, attempt, baseDigest, worker, deadline, outputDir, state)`. Keep `.result.json` in the run root, attempts immutable below `attempts/<node>/<n>/`, with content-free receipts, commands, reasons and measured budget. Do not estimate missing token telemetry. Acknowledge joins only after every artifact verifies. Reconcile uncertain work and active process groups before resuming from the checkpoint.

## 4. Evaluation design and stopping decisions

**89 freezes the instrument, not the answer.** Extend `p73-raw-bundle.ts`, `p73-threshold-engine.ts`, `p82-qualification-bundle.ts` and `p82-agent-utility-audit.ts`. Provide an executable adapter for the new raw rows. A summary with a favorable flag is not input to a verifier expecting a different schema. Require a complete roster of `(track, world, cluster, variant, budget, trial, revision, stage)` plus expected outcome class, observed result, evidence-binding digest, time, tokens, model calls, cost basis and build hashes. Store evaluation labels outside author and reader inputs. Recompute from independent observations, not self-reported counters. Duplicate, missing, swapped, truncated, contaminating or cross-build rows fail validation.

| Track | Sampling, controls and decision |
|---|---|
| Longitudinal development | Inspect ≥30 authorized or synthetic traces, classify failures, label synthetic separately. Use ≥48 development worlds across personal preference, multi-party attribution, policy exception, document revision, operational incident and code handoff. Per world run 3 sessions, distinct actors and working directories: learn → revise with worker offline → resume after process death. Include a decisive change **after** retrieval and an unrelated surviving target. Log each transition. |
| Deterministic workflow | Use generated event schedules with recorded seeds and a separate in-memory event ledger as oracle. No candidate imports in the ledger. Include equal timestamps, out-of-order delivery, canceled streams, owner repeats, independent support, membership additions, stale workers, deleted data and replica convergence. At each boundary grade assigned source bytes, returned content, shape, authoritative state and effects. Count SQL writes across opened stores, intercepted outbound requests and audit events; first prove each counter on a permitted write or a local stub. |
| Fixed-reader diagnostic | Pin the full licensed LongMemEval-S input. Remap **all** IDs, URI components, roles that encode labels and filenames before indexing or rendering; preserve an evaluator-only inverse. Shuffle opaque IDs and verify predictions do not follow them. Re-run all 500, reporting each official family. Measure candidate, ranked, visible, post-filter and complete gold support, answerable denominator 470, separate 30 strict-empty, reader refusals, false abstentions and matched topic/size negatives. Run `runFixedReaderQa` and `runPacketVsRawAblation` at fixed ranking; only then vary retrieval. Use independent evidence-span checks. |
| Reader calibration | Pin reader, tokenizer, prompt, rubric, sampling policy, effective provider and grader. Prefer exact structured labels; for open text use two independent human annotations, record agreement before reconciliation, hold out ≥30 human passes and ≥30 failures, require TPR ≥.90, TNR ≥.85 and order-swap gap <3 pp per `p63-lme-qa.ts`. Report calibrated rate and interval. No human labels → no graded generative claim. |
| User utility | Run S, P when distinct, candidate, candidate with the tested feature disabled, direct evidence-only retrieval and an evaluator-only oracle packet. Include no-memory, raw lexical, native notes and full context where applicable under the inherited protocol. An oracle is an upper diagnostic, never the claim baseline. Reset identical state, rotate order, 1,024 and 4,096 all-in tokens, three fresh trials. Keep full-context overflow explicit. Grade real first actions using `executeFirstActionInDisposableWorld` and hidden checks after real host/process changes. Do not simulate multiple sessions in one prompt. |
| Independent confirmation | Partition by project, user, topic template and revision lineage before development. Reserve a disjoint variance pilot of ≥72 worlds and separate ≥80 decision pairs and ≥80 edge cases. Size **new** confirmation for 80% power to detect 5 pp paired difference at two-sided α=.05 using pilot discordance and whole-cluster simulation; freeze the resulting n, strata, power calculation and budget before access. Underpowered or unavailable → inconclusive. Never tune on the 500-question regression or an earlier holdout. Include same/cross-language tests on actual reopened stores in ≥10 languages with both ASCII and non-Latin controls; do not extrapolate a pooled gain to each language. |
| Operations | 5 independent processes per scale; include 4,096-row and 64 MiB snapshot boundaries. Sweep 0.1/1/10/50/100% eligibility. Warm, then 100 deterministic edits from writer A and separately writer B in another process, alternating add/supersede/forget with fresh queries. Record rebuild pages, cold and warm RSS, p50/95/99, queue age, timeouts, health, WAL, fresh/canceled work, restore and exact authorized hit order. Try a bounded committed-change replay only if measured reload work dominates. On gaps, discard the cache and rebuild safely. |

Freeze a separate claim per feature, one primary endpoint and a secondary family. Bootstrap **paired world differences** by resampling independent clusters within strata (seed 42, ≥10,000 draws), preserving trials and revisions together; report 95% intervals, wins/losses/ties, exact paired test on independent units and Holm-adjusted secondary p-values. Report Wilson intervals for independent binary rates and flag n<30. A flattened per-turn bootstrap or a mean of per-shard rates is invalid. Price all requests, cached input, failed attempts and ingestion. Lost, invalid or timed-out required episodes score unsuccessful, never disappear. Missing measurement blocks the corresponding claim.

**Stop rules.** Allow at most three predeclared development variants per hypothesis and one repair only if the node budget allows it. Stop after two rounds with <0.3 pp quality and <5% cost improvement. Never retry a performance miss on confirmation. A verified null result can seal the unchanged parent with `rejected` for an optional feature. An inconclusive optional experiment keeps the route disabled and claim open. A missing required control, G0 violation, mandatory failed floor or execution budget exhaustion blocks the seal. A rejected dependency cannot power a downstream claim. Keep config, variant and outcome ledger, including failures. Changes to data, evaluator, contract, binary or actual provider invalidate dependent judgments.

## 5. Commands and handoff

Safe static commands from the repository root:

```sh
GRAPH=plans/2026-12-28-continuous-learning.graph.json
python3 -m ops.execution.graph_runner --json validate "$GRAPH"
python3 -m ops.execution.graph_runner --json plan "$GRAPH" --harness opencode
```

After start, `RUN` is the absolute run directory and `JOIN` one of `inputs89`…`inputs98` or `reviews98`. Execute `python3 -m ops.execution.graph_runner --json join "$GRAPH" "$JOIN" --results "$RUN"` and retain the decision. `commands.json` binds each measurement/check to an actual argv array, cwd, applicable gates, expected exits, driver digest, licensed input, output schema, seed, hardware, deadline and expected counts. Register new drivers as deliverables of 89 before judging anything; refuse a missing command. Check preflight in a disposable copy with a clean environment and temporary homes.

Serialize heavy commands with `flock -E 75 -w 60 "$HOME/.local/state/agent-orchestration/heavy.lock" timeout -k 10 <seconds> <argv...>`. Exit 75 queues a retry within the remaining budget; a timeout is a recorded failure. Budget 900 s per suite, 300 s per smoke and up to 14,400 s per authorized large run inside the node ceiling. Preflight fixes the aggregate time, disk, tokens, model calls and spending ceiling; a missing budget is not unlimited. Checkpoints record attempts, pending leases and exact next node at every boundary. Reap the entire process group on expiry and verify listeners and scratch paths before cleanup.

| Stage | Required checks |
|---|---|
| `measureNN` / `checkNN` | Base versus candidate trace; installed consumer success, broken or disabled control, migration/reopen, withdrawal, version fallback, retained state, registered metrics, target package tests and `bun --no-env-file run typecheck` for TS. Attach a [slice record](../docs/engineering/SLICE-RECORD.md) and the consumer inventory. |
| `check98` and `gates` | `git diff --check`; `bun --no-env-file run` with each of `typecheck`, `test:ts`, `test:py`, `test:e2e`, `test:hermes-onboarding`, `scripts/release/quickstart-smoke.ts --require`, `scripts/release/pack-and-smoke.ts`, `scripts/release/p71-license-audit.ts --json`; `node apps/docs/scripts/validate-docs.mjs`, `node apps/docs/scripts/check-receipt-parity.mjs --strict`, `node apps/skills-portal/scripts/build-manifest.mjs --check`, plus registered suites. Run in identical isolated copies, check generated diffs. If the four-tier receipt changes, follow `CLAUDE.md` skill parity. |
| `freeze98` / `qualify` | Record independent source, evaluator, target, package, host and model digests. Replay clean rows and deliberately corrupted bundles. Run `bun --no-env-file run evals/reproduce/src/verify-qualification.ts "$BUNDLE" --json` and repeat with `--thresholds --expected-tree "$DIGEST"` only for compatible bundles. Demand the registered raw-row validator for new metrics, independent recomputation and exact denominator parity. |
| `methods98` / `integrity98` | Separate fresh reviewers verify design, calibration, leakage, paired uncertainty and cost; and installed reachability, authority, deletion, migration, licensing, failure and rollback. Each can block. Only dual success on the frozen bytes permits integration. |

**Failure and handoff:** halt affected dispatch, fence pending writes, save a content-free failure trace, restore the last verified scratch state, replay current revocations and verify the working parent. Never roll back tombstones or grants to an older, more permissive state. If the live delta has already landed, reverse only owned changes after a drift check. Report accepted, rejected, blocked and unmeasured claims, raw artifact paths, exact package hashes, measured resource use, cleanup, next owner and resume command. A local experiment cannot establish operational adoption or independent reproduction.
