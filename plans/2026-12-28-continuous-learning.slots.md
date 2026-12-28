# Continuous learning · 32 assignments per wave

[Spec and gates](../docs/v2/27-CONTINUOUS-LEARNING.md) · [Execution and custody](2026-12-28-continuous-learning.md#3-dispatch-and-custody) · [Graph](2026-12-28-continuous-learning.graph.json)

Each cell after the workstream is one fresh, independent brief. Row **i** uses slots **i**, **i+8**, **i+16**, **i+24**, padded to two digits. For example `p90-03` specifies fencing, `p90-11` proposes it, `p90-19` proves valid publication, and `p90-27` tries a stale submission. All start from the same frozen parent. There are no sibling dependencies. The graph carries the exact assignments; use its node IDs in the journal.

| Slots | Return in the isolated attempt directory |
|---|---|
| 01–08 | `contract.json`: path and symbol, current observation, proposed observable, input types, condition that would falsify the change. |
| 09–16 | `proposal.json`: minimal scratch patch, path list, assumption, predicted effect, revert; or evidence for retaining the parent. In 89 and 98 only evaluator tooling is allowed. |
| 17–24 | `positive.json`: consumer fixture, independent expected outcome, replay command and patch for a reachable success. |
| 25–32 | `negative.json`: mutation, counterexample or failure injection, expected detection, counterfactual control and recovery check. |

Every return includes the parent digest and artifact hashes. Only the binder assembles shared files in scratch. The coordinator runs acceptance checks. No branch may inspect sealed labels or write live paths.

## 89 · Measure the complete loop

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Snapshot | Inventory source and packed roots | Build isolated reference loader | Resolve each package from its own root | Detect accidental import from current tree |
| 2 · Admission | Map event-to-effect observations | Instrument capture and outbound stubs | Record authorized synthetic turn once | Detect a second effect after replay |
| 3 · Worker | Enumerate crash boundaries | Add deterministic clock and process driver | Observe on-time owner submission | Reproduce expired lease after reopen |
| 4 · Projection | Specify permitted section set | Capture full structured and rendered packets | Observe explicit matching page lookup | Reproduce unrelated blocks on empty recall |
| 5 · Answers | Define answer and citation rubric | Wire fixed-reader input masking | Accept fully sourced correct answer | Reject wrong polarity with all gold passages |
| 6 · Worlds | Define reset and role separation | Extend disposable first-action runner | Run two principals across a restart | Detect handoff simulated in one prompt |
| 7 · Statistics | Define clusters and paired roster | Recompute intervals from raw pairs | Recover known paired distribution | Reject repeated turns counted as new worlds |
| 8 · Verification | Specify digest and command registry | Add raw-row verification entry point | Accept complete minimal evidence package | Reject missing trial and swapped arm digests |

## 90 · Recover work

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Schema | Map legacy order and result readers | Draft additive state migration | Reopen legacy completed order | Interrupt upgrade and test recovery |
| 2 · Claim | Define expiry and eligible order | Implement indexed claim or reclaim | Two workers produce one current lease | Reject a second pre-expiry claim |
| 3 · Fencing | Define generation and effect boundary | Bind publish to current generation | Current owner publishes once with audit | Same principal submits prior generation |
| 4 · Intent | Trace source commit into work | Persist coalesced intent with source | Committed range drains after lost wakeup | Rollback must leave no orphan order |
| 5 · Backoff | Classify permanent and transient errors | Persist attempts and eligibility | Recover transient failure after restart | Exhausted work cannot report success |
| 6 · Cancellation | Specify cancellation while computing | Fence publication and abort pending call | Observe canceled order and clean successor | Late completion cannot touch any belief |
| 7 · Fairness | Derive admission and fairness budget | Page bounded work across scopes | Quiet scope progresses under load | Flood a single target and check memory cap |
| 8 · Diagnostics | Define job states and visibility | Project age and failure reason in jobs | Observe claim and completed receipt | Denied caller cannot infer backlog |

## 91 · Admit once

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Scope profile | Define policy narrowing and readback | Route preview and apply through core policy | Reapply unchanged profile with zero effects | Reject a profile carrying a grant |
| 2 · Consent | Trace host choice to each purpose | Share admission across automatic writers | References-only checkpoint resumes | Revoke after admission before promotion |
| 3 · Delivery | Define event identity and acknowledgment | Bind stable event key to admitted digest | Replay identical event after reopen | Changed payload cannot reuse event ID |
| 4 · Ordering | Define contiguous stream cursor | Handle missing ranges and final turns | Close a gap and advance once | Partial stream must not enter learning |
| 5 · Provenance | Distinguish speaker from signer | Preserve role and source-time binding | Separate two speakers with same wording | Tool echo cannot become user preference |
| 6 · Minimization | Inventory all payload destinations | Apply admission before model and storage | Clean content remains verbatim | Synthetic marked field reaches no raw sink |
| 7 · Promotion | Specify staging lifetime and explicit promote | Connect signed evidence and durable intent | Authorized promotion creates one evidence root | Expired staging cannot be promoted |
| 8 · Feeders | Define authoritative absence by revision | Reconcile folder and Git sweep outcomes | Confirm deletion from complete enumeration | Parse failure preserves previous identity |

## 92 · Maintain a question

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Grouping | Bind subject, speaker, context and time | Scope incremental observation grouping | Exact repeat preserves claim identity | Same text in different context stays separate |
| 2 · Standing | Specify authoritative proof lookup | Connect proposals to normal standing path | Independent approved support survives | A model flag cannot grant approval |
| 3 · Conflict | Define version and dissent precedence | Link refinements and preserve alternatives | Effective correction closes proper interval | Arrival order cannot silently settle dissent |
| 4 · Definition | Define question selector and section ownership | Extend page definition and preview | Read back an unchanged definition | Reject nested page support and cycles |
| 5 · Membership | Map selector keys to change events | Track coverage watermark and validity deadlines | New exception dirties a complete list | Unrelated change must preserve siblings |
| 6 · Publication | Specify expected revision and delta grammar | Validate and publish section operations atomically | Update one section with stable neighbors | Reject a stale preview after a manual edit |
| 7 · Read safety | Trace page and snapshot consumers | Bind read projection to current dependencies | Fresh named brief needs no model | Withhold revoked support while worker stopped |
| 8 · Rebuild | Define ledger-based reconstruction oracle | Add incremental work counters | Rebuild identical claims from retained roots | Detect no-op refresh that rewrites content |

## 93 · Deliver the proof

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Selectors | Specify bounded metadata truth table | Push shared eligibility before candidate caps | Rare eligible result survives top-one | Excluded parent cannot support a derived hit |
| 2 · Clocks | Trace both cutoffs through clients | Bind event interval and reference instant | Late correction differs across recorded times | Future corroboration cannot affect old score |
| 3 · Identity | Inventory entity-keyed projections | Resolve supported aliases across sessions | Renamed entity reaches current path | Homonym must not merge across contexts |
| 4 · Language | Specify script and source-span fidelity | Align lookup folding and safe excerpt edges | Reopen and cite mixed-script source | Reject translated or broken-codepoint quote |
| 5 · Packing | Define complete proof and byte accounting | Pack multiple verified spans atomically | Exact-fit two-span proof round-trips | One-token deficit yields typed incompleteness |
| 6 · Side fields | Trace watches, neighbors and living blocks | Restrict projections to the final proof | Only relevant current section appears | Empty answer cannot carry unrelated context |
| 7 · Traversal | Define missing constraint and search cap | Gate expansion on uncovered support | Retrieve missing bridge within deadline | Shuffled and removed edges reveal shortcuts |
| 8 · Transport | Specify narrow installed client contract | Connect CLI and HTTP SDK through Core | Run complete offline milestone across restart | Detect dropped restriction on old endpoint |

## 94 · Answer

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Outcomes | Map resolution states and missing fields | Add client answer schema and validator | Return partial evidence with missing part | Never present incomplete count as exact |
| 2 · Planning | Define bounded follow-up conditions | Target missing facts with a shared deadline | Resolve a two-source question | Repeated support stops before next call |
| 3 · Grounding | Define claim-to-proof completeness | Validate citations before final rendering | Verify multiple claims against exact spans | Wrong parent with same text fails |
| 4 · Abstention | Separate silence, ambiguity and conflict | Adapt verifier to visible proof and cancellation | One focused clarification resolves identity | Unsupported premise cannot become supported |
| 5 · Synthesis | Trace optional client reader and output fence | Compose verified claims with extractive fallback | Answer offline without reader | Invalid structured output cannot escape stream |
| 6 · Decisions | Define scope and calibration identity | Route optional typed triage with cost meter | Agreed calibrated decision saves a call | Expired model stamp forces safe fallback |
| 7 · Client parity | Specify local callback versus remote capability | Expose effective mode and unsupported errors | Embedded and HTTP clients agree on proof | Never silently discard requested verifier |
| 8 · QA audit | Specify raw, packet and follow-up arms | Capture per-stage QA and spend receipts | Recompute answer and support separately | Detect label-bearing session text |

## 95 · Learn safely

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Triggers | Define material task changes | Connect current watch deltas to shadow checks | Show sourced notice for a changed constraint | Suppress unrelated activity and self-echo |
| 2 · Attention | Define dismissal and deduplication lifetime | Limit discretionary notices per task revision | New revision permits a fresh notice | Duplicate poll cannot repeat the same hint |
| 3 · Pre-action | Define revision check at execution | Bind installed action to live dependency oracle | Unaffected edit still proceeds | Revoke between lookup and edit |
| 4 · Feedback | Map ratings to presentation only | Connect outdated signal to review queue | Curator sees review reason | Repeated likes cannot change standing |
| 5 · Outcomes | Define minimal consented outcome | Record exact procedure and result identity | One completed trial records once | Missing grant yields no outcome row |
| 6 · Applicability | Bind tool version and prerequisites | Enforce procedure eligibility at serve time | Current scoped version is usable | New tool schema invalidates old practice |
| 7 · Utility | Define matched intervention trial | Wire independent on/off world replay | Detect benefit on known helpful fixture | Frequency-only or harmful version stays hidden |
| 8 · Retirement | Define withdrawal and reactivation evidence | Persist version-specific retirement triggers | Reviewed replacement survives restart | Old version cannot inherit new approval |

## 96 · Install and inspect

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Setup | Inventory supported install artifacts | Preview minimal setup and exact undo | Reinstall with unchanged user configuration | Uninstall preserves unrelated hook edits |
| 2 · TypeScript | Map local and remote lifecycle | Add before-turn and final-turn helper | One fence and one committed streaming result | Abort emits no complete turn |
| 3 · Python | Map sync and async completion | Align session helper and outcome types | Async generator resumes without duplication | Transport failure cannot corrupt caller output |
| 4 · MCP | Map proof fields to canonical tools | Preserve decisive fields in compact mode | Validate live structured output in both modes | Tiny response cannot shed a conflict silently |
| 5 · Handoff | Specify actor and recipient separation | Wire Pi and Hermes session transitions | Both directions complete a cited edit | Missing grant blocks transfer across restart |
| 6 · Coding hosts | Inventory generated hooks and loading | Add opt-in lifecycle setup and doctor probe | Installed host observes session start | Tools-only choice never seeds a repository |
| 7 · Inspector | Map mounted review and quote journey | Bind live section, provenance and refresh preview | Keyboard navigation preserves selected claim | Revoked selection loses cached content |
| 8 · Activation | Define first-use timing boundaries | Supply tested minimal examples and host fixture | Clean install reaches a verified local quote | Negatives expose unintended tool activation |

## 97 · Operate under change

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Load | Specify arrival process and idle windows | Generate paced writes and mixed reads | Reconcile acknowledged and terminal events | Account for every timed-out read |
| 2 · Multi-process | Identify vector epoch rebuild triggers | Instrument committed delta and reload cost | Same-process mutation preserves fresh hits | Second writer exposes full reload or stale hit |
| 3 · Footprint | Define cold start and slab boundary sweep | Meter RSS, WAL, hydration and cancellation | Warm filtered read matches exact pool | Overflow must fall back within memory cap |
| 4 · Readiness | Distinguish health and queue freshness | Add scoped readiness and drain telemetry | Healthy worker recovers after pause | Stalled learning cannot report current state |
| 5 · Restore | Inventory durable and disposable state | Extend backup parity and rebuild checks | Reopen with surviving current brief | Old backup cannot reverse a later withdrawal |
| 6 · Sync | Map accepted records and local-only state | Invalidate local projections on replica apply | Repeated import converges without new votes | Foreign lease or grant cannot authorize work |
| 7 · Erasure | Inventory all derived payload copies | Connect retirement to existing deletion cascade | Unrelated section survives deletion | Reindex cannot recover forgotten text |
| 8 · Rollback | Specify compatible reader horizon | Rehearse disable and verified recovery | Restore previous supported path safely | Older reader must refuse unknown restrictions |

## 98 · Qualify

| Row · workstream | Contract | Proposal | Positive control | Negative control |
|---|---|---|---|---|
| 1 · Identity | Inventory candidate and packed artifacts | Recompute independent tree and package digests | Packed entry resolves correct build | Detect a sibling build or changed lock |
| 2 · Custody | Define disjoint split manifest checks | Verify access and exposure records | Full disjoint roster accepted | Near-duplicate revision across splits fails |
| 3 · Inference | Define paired claims and denominators | Recompute cluster bounds and adjusted tests | Recover known discordant counts | Shard means cannot replace missing raw rows |
| 4 · Answers | Specify reader and judge provenance | Verify proof, verdict and calibration linkage | Regrade sealed development sample | Reader refusal cannot count as strict empty |
| 5 · Actions | Define executed-effect receipt chain | Replay state, independent tests and proof | Accept legitimate no-mutation decision | Reject repair credited as first action |
| 6 · Operations | Map service claims to per-run traces | Recompute latency, drain and cost from events | All five starts accounted for | Missing failure or unknown price blocks claim |
| 7 · Distribution | Define supported surface and license roster | Verify packaged host and schema evidence | Confirm offline setup and all eight tools | Mock host cannot claim installed coverage |
| 8 · Reversibility | Inventory residual obligations and owners | Assemble rollback and handoff verifier | Replay signed withdrawal on restored state | Stale review digest cannot authorize integration |
