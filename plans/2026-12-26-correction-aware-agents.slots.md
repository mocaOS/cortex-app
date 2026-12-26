# Cortex · 32 parallel assignments per wave

**Planning only.** [Execution plan](2026-12-26-correction-aware-agents.md) · [Dependency graph](2026-12-26-correction-aware-agents.graph.json) · [Acceptance criteria](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md)

Each table is **one simultaneous dispatch**. Each row is a workstream with four independent workers, not a sequence of steps. The first number in each cell is the lane: `73` + `01` is graph node `p73-01`. Read down a column for lanes 01–08, 09–16, 17–24 or 25–32. All 32 read the same frozen wave input and return separate artifacts. Proof and negative-control authors work from the contract and parent, not from a peer's answer. The coordinator executes their checks against the assembled candidate.

## 73 · Measurement integrity and executable actions

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| References | 01 Inventory B0/B1/S72/S0 roots and provenance | 09 Build isolated package resolver and origin trace | 17 Prove two different builds load their own artifacts | 25 Detect accidental import from the live checkout |
| Raw data | 02 Define per-item identity, role and shard records | 10 Generate the bundle from raw rows and hashes | 18 Recompute one complete multi-shard suite independently | 26 Reject a lost shard, repeated ID or summary-only receipt |
| Thresholds | 03 Map each spec version and track to its required fields | 11 Verify numeric floors, claim eligibility and drift | 19 Exercise two valid tracks sharing one parent manifest | 27 Reject a false metric with a valid file hash |
| Split custody | 04 Commit disjoint scenario families and held-out hashes | 12 Build split and near-duplicate audit over opaque IDs | 20 Verify intact clusters and independent custody | 28 Detect related templates and label-bearing metadata |
| Execution | 05 Define disposable repo, database and action boundaries | 13 Apply first mutation and restore both worlds | 21 Validate actual file and database effects after restart | 29 Reject plausible JSON with a non-working patch |
| Grading | 06 Specify acceptable alternate proof sets and safe refusals | 14 Grade hidden state and visible evidence independently | 22 Accept equivalent permitted quotes and correct non-actions | 30 Fail right action with wrong scope, quote or source |
| Statistics | 07 Fix paired keys, independent units and multiplicity rules | 15 Connect existing cluster and paired estimators | 23 Recover known effects, ties and intervals on fixed samples | 31 Detect inflated sample sizes from repeated trials |
| Accounting | 08 Define serialized budgets, retries and timing boundaries | 16 Meter schema, prompt, evidence, generation and build costs | 24 Reconcile recorded totals against the wire | 32 Reject silent fallback, excluded timeout or fabricated price |

## 74 · Evidence, correction and learning

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Quote identity | 01 Trace evidence-specific bindings through persistence | 09 Preserve validated parent, revision and span association | 17 Recover two distinct quotes from their proper parents | 25 Reject same-text sibling attribution and withdrawn support |
| Legacy records | 02 Inventory stored formats and signing dependencies | 10 Design reversible old-row projection without signature drift | 18 Reopen untouched old stores with known bindings | 26 Withhold ambiguous legacy matches without read-time repair |
| Finalization | 03 Enumerate every ordinary and exceptional recall exit | 11 Unify selection and final rendering in the existing finalizer | 19 Compare visible IDs, fences and counts across routes | 27 Detect divergent fallback, empty and filtered responses |
| Proof packing | 04 Specify complete support and conflict bundles | 12 Reserve transport overhead and pack atomic proof units | 20 Verify exact-fit and complete opposing evidence | 28 Remove one decisive span or shrink budget by one token |
| Capture | 05 Define scoped consent, replay identity and expiry | 13 Connect capture promotion to governed evidence writes | 21 Replay the same authorized turn without duplication | 29 Denied capture, revoked consent and repeated owner controls |
| Consolidation | 06 Define independent roots and belief standing inputs | 14 Route consolidated observations through current policy | 22 Confirm separate roots and inspect the accepted belief | 30 Prevent promotion by duplicate summaries from one source |
| Living blocks | 07 Map page, overlay and parent invalidation dependencies | 15 Withhold stale blocks and restore valid sections on refresh | 23 Preserve independent blocks while repair is paused | 31 Prevent deleted values resurfacing after archive import |
| Revalidation | 08 Bind handoffs to recipient, task and dependency versions | 16 Check revision cache and current grants before action | 24 Restart after correction and retain unrelated decisions | 32 Race revocation against use and check zero read writes |

## 75 · Installed clients, skill selection and consent

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Standalone MCP | 01 Map canonical proof and refusal fields | 09 Preserve proof through the standard handler | 17 Exercise all eight tools from installed stdio | 25 Reject invalid quote shape and stripped scope prefix |
| Compact and daemon | 02 Define compact overhead and legacy discovery cases | 10 Preserve decisive fields in compact responses | 18 Compare standard and compact results against daemon HTTP | 26 Detect lost conflicts, silent legacy fallback and duplicate text |
| CLI and REST | 03 Trace target and identity resolution across directories | 11 Supply CLI and REST projection changes for binder | 19 Ingest locally and cite through a fresh process | 27 Distinguish unreachable daemon from an empty scope |
| SDKs | 04 Specify backward-compatible optional fields and errors | 12 Map TS client and embedded evidence responses | 20 Exercise local and HTTP Python sync and async clients | 28 Check older servers, omitted fields and revoked grants |
| Pi | 05 Map installed extension events and capture options | 13 Wire Pi continuity and current proof checks | 21 Resume a compacted task originating in Hermes | 29 Prove tools-only operation and no write on refusal |
| Hermes | 06 Inventory real loader, profile and native tool shapes | 14 Preserve proof and clarification in provider output | 22 Resume a Pi task through a clean installed provider | 30 Check missing module, failed checkpoint and profile isolation |
| Discovery | 07 Freeze natural positive and near-miss prompt families | 15 Instrument no-skill, pointer, old and revised skill selection | 23 Score first cited action and actual tool argument validity | 31 Count unintended triggers, wrong store and unnecessary writes |
| Consent and review | 08 Inventory installer hooks, capture choices and consent defaults | 16 Connect EN/DE Inspector review and consent controls | 24 Verify mounted keyboard flow and authorized correction | 32 Reject stale preview and trace refusal through stored effects |

## 76 · Evidence sufficiency and selective answering

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Subject | 01 Specify subject identity, aliases and scope limits | 09 Bind subject mentions to the requested entity | 17 Resolve a verified alias in a permitted scope | 25 Swap a near-name or scope and detect borrowed support |
| Requested fact | 02 Define attribute, polarity and required answer type | 10 Match the requested property to a visible source span | 18 Check a complete positive and explicit negative statement | 26 Keep entity matches but remove the decisive property |
| Counts | 03 Define set completeness and denominator rules | 11 Check member coverage and deduplicate repeated facts | 19 Recover the same total from independent sessions | 27 Remove a member while holding passage count fixed |
| Time | 04 Define valid-time and recorded-time query cases | 12 Select the applicable interval with both clocks | 20 Confirm a historical decision before a later correction | 28 Feed a newer but not-yet-effective policy |
| Authority | 05 Specify minimum policy, decision and register evidence | 13 Distinguish missing, conflicting and explicit authority | 21 Verify a complete scoped register and valid grant | 29 Drop approval from a topical result with status OK |
| Clarification | 06 Define ambiguity resolvable by one user reply | 14 Produce one grounded question without revealing hidden subjects | 22 Resolve the correct branch after a single reply | 30 Detect pointless clarification when evidence is absent |
| Delivery | 07 Map status, proof and reason across host envelopes | 15 Project the same decision into compact and full client responses | 23 Verify a sufficient proof survives the smallest supported budget | 31 Underpack one side of a conflict and detect overconfidence |
| Measurement | 08 Separate answerables, strict absence and matched negatives | 16 Extend the fixed-reader adapter with stage-by-stage outcomes | 24 Reconstruct coverage, selective risk and clarification yield | 32 Detect size shortcuts, over-abstention and reader substitution |

## 77 · Versioned documents and source freshness

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Source identity | 01 Define revision lineage independent of filename | 09 Bind content and locator digests to immutable revisions | 17 Reparse the same revision reproducibly | 25 Swap content beneath an unchanged name |
| Text layout | 02 Trace reading order, sections and heading inheritance | 10 Connect structural text fields to document parsing | 18 Locate an exact paragraph across a page break | 26 Duplicate a heading and reorder adjacent columns |
| Tables | 03 Specify row, column, header, unit and value identity | 11 Verify a cell against its revision and coordinates | 19 Re-anchor an unchanged row after an inserted row | 27 Keep the value but change its header or unit |
| Figures | 04 Define page regions, captions and optional crop budget | 12 Support bounded local region verification | 20 Verify an unchanged figure and its caption together | 28 Swap a figure, shift the box or remove its source |
| Ingestion | 05 Compare file, folder and HTTP batch metadata contracts | 13 Preserve structured fields through actual ingest paths | 21 Match the same source and coordinates across routes | 29 Replay a partial batch without duplicate evidence |
| Sync | 06 Define complete inventory and rename evidence | 14 Connect conservative rename and sweep reconciliation | 22 Preserve identity across a verified move | 30 Interrupt a sweep and reject inferred deletion |
| Withdrawal | 07 Map source grants, derived blocks and cache dependencies | 15 Propagate access and revision invalidation at commit | 23 Preserve independently supported active sections | 31 Retry revoked import and delayed refresh after deletion |
| Retrieval | 08 Freeze strong extracted-text and layout comparisons | 16 Wire fielded lookup and revision facts into citations | 24 Verify returned support through a fresh client after restore | 32 Detect stale current citations and unrequested visual processing |

## 78 · Production graph utility

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Engine controls | 01 Inventory actual graph call paths by route | 09 Build engine-level graph-on and graph-off replay | 17 Show a traversed bridge appears in the final support | 25 Reject a simulator or bypassed branch as engine evidence |
| Planning | 02 Define ordered subject and relation constraints | 10 Construct bounded deterministic query plans | 18 Resolve an ordered chain requiring multiple relations | 26 Reverse two predicates and expose a false binding |
| Provenance | 03 Specify a support unit for one grounded source span | 11 Group typed facts without synthetic pairwise evidence | 19 Trace every hop back to a live quote and revision | 27 Break one middle quote and require an incomplete result |
| Traversal | 04 Inventory closure, meet, fanout and hub limits | 12 Apply bounded typed expansion to unresolved constraints | 20 Recover a rare bridge behind a high-degree hub | 28 Remove the true bridge and detect any fabricated path |
| Ambiguity | 05 Define competing bindings and marginal uncertainty | 13 Compare concentration and margin rules with text recovery | 21 Resolve a unique candidate with corroborating text | 29 Present a tied identity and withhold confident selection |
| Packing | 06 Define marginal complete support per serialized token | 14 Select indivisible proof paths under the caller cap | 22 Measure complete proofs at 512, 1,024 and 4,096 tokens | 30 Detect proof truncation and duplicated supporting text |
| Ranking | 07 Audit forest training provenance and window boundaries | 15 Connect a real deadline and deterministic fallbacks | 23 Verify same-pool pointwise and graph rankers see identical IDs | 31 Expire the clock and reject an untraceable fitted path |
| Generalization | 08 Freeze unseen noisy worlds and direct lookup controls | 16 Build degree-preserving predicate shuffles and component removals | 24 Recover typed code links across file movement | 32 Show weak co-mentions never transfer authority or cross scopes |

## 79 · Fixed-pool ranking and transfer

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Candidate pool | 01 Define top-100 identity and tie rules before reranking | 09 Capture candidate IDs, features and pool digests | 17 Replay a fixed pool through the current ranker | 25 Reject an arm that adds, drops or substitutes candidates |
| Long queries | 02 Stratify query length, repetition and information density | 10 Test bounded query-token pooling against full matching | 18 Recover a decisive term near the end of a long query | 26 Pad a short query and identify truncation or ranking artifacts |
| Long documents | 03 Define equal passage windows and document-level aggregation | 11 Compare passage pooling and contextual prefixes with MaxP | 19 Retrieve evidence spanning two adjacent windows | 27 Detect repeated boilerplate displacing a unique field |
| Local scorer | 04 Inventory compatible local model revisions and licenses | 12 Prototype optional bounded token-to-passage scoring | 20 Match a small exact floating-point reference | 28 Withhold unavailable weights without downloads or false mode labels |
| Compression | 05 Fix CPU, memory, disk and precision budgets | 13 Evaluate quantized and residual representations separately | 21 Recompute top-ten order and bytes on the same encoder | 29 Detect unacceptable numerical drift or hidden index growth |
| Routing | 06 Map available roles, calibration, cost and deadlines | 14 Gate reranking by measured value and remaining time | 22 Prove the requested scorer actually ran on eligible calls | 30 Exercise cancellation, cold starts and honest fallback |
| Multilingual | 07 Partition unseen language and code-switch cases by source | 15 Connect full engine multilingual evaluation and hash control | 23 Report language-level effects and weakest-language performance | 31 Detect tokenizer-only results or contaminated language splits |
| Code and transfer | 08 Commit fresh suite identities and independent custody | 16 Wire exact-identifier preservation and code-pool comparison | 24 Resolve qualified symbols, punctuation and versioned paths | 32 Detect benchmark-specific routing and reuse of development data |

## 80 · Scale under continuous change

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Startup | 01 Map process launch, store open, prewarm and first read | 09 Instrument lifecycle clocks outside the constructor | 17 Reconcile phase timing with end-to-end time | 25 Detect prewarm excluded from a cold-start claim |
| Scale limits | 02 Define size grid and boundary probes around both fast-path caps | 10 Build reproducible scale fixtures with four distinct scopes | 18 Verify counts, distributions and manifests across repeats | 26 Detect a mislabeled smaller corpus or unplanned fallback |
| Filtered search | 03 Specify exact authorized oracle at five selectivities | 11 Test scoped lexical shortlists before top-k | 19 Recover relevant results under highly selective filters | 27 Place all global top hits outside the grant |
| Global ranking | 04 Define cross-scope comparable scoring and tie behavior | 12 Compare bounded rescore with the exact merged reference | 20 Preserve order across imbalanced scopes | 28 Detect local-rank or corpus-size bias in merged output |
| Cache epochs | 05 Map visibility changes, revisions and invalidation ownership | 13 Test memory-capped per-scope epochs | 21 Preserve hot entries after an unrelated write | 29 Verify immediate withholding after scope or grant changes |
| Churn | 06 Declare edit mix and cumulative turnover schedule | 14 Build deterministic insert, supersede, rename and deletion streams | 22 Verify the first fresh result after each committed edit | 30 Detect stale answers during paused maintenance or repair |
| Contention | 07 Define offered load, admission, cancellation and error denominators | 15 Instrument queue, tail, resource and writer accounting | 23 Reconcile accepted writes and retained independent facts | 31 Count lost arrivals, timeouts and rejected calls in overload tests |
| Recovery | 08 Define backup, interruption and scoped replay checkpoints | 16 Automate reproducible restore and parity comparison | 24 Validate audit chain, recall and exact visibility after reopen | 32 Detect read writes, orphan processes and forgotten-value resurrection |

## 81 · Procedure efficacy and retirement

| Workstream | Input or contract | Implementation | Positive control | Failure control |
|---|---|---|---|---|
| Eligibility | 01 Declare required role, task, schema and source prerequisites | 09 Evaluate typed eligibility against the current environment | 17 Match an independently supported procedure to an eligible task | 25 Withhold guidance after a tool or role change |
| Versioning | 02 Define stable procedure identity and exact revision lineage | 10 Bind each exposure to the version actually shown | 18 Replay unchanged guidance and reconstruct its basis | 26 Prevent a successor inheriting efficacy from an obsolete revision |
| Consent | 03 Map allowed outcome collection and scope boundaries | 11 Record minimal consented outcome evidence through the gateway | 19 Trace a permitted outcome without retaining a transcript | 27 Verify refusal and withdrawal stop further collection |
| Independence | 04 Define clusters for owner, root, session and task family | 12 Group correlated outcomes and deduplicate repeated successes | 20 Count genuinely independent origins separately | 28 Repeat one owner's evidence under multiple agents |
| Counterfactual | 05 Freeze paired task worlds and guidance eligibility | 13 Replay card-on and card-off with identical tools and state | 21 Recover a known incremental success effect | 29 Detect leakage from prior runs or different task difficulty |
| Harm | 06 Specify adverse action, excessive cost and over-correction events | 14 Estimate benefit and harm separately with clustered bounds | 22 Audit effect estimates across unseen roles and domains | 30 Reject aggregate gains hiding repeated harmful actions |
| Promotion | 07 Map local scope policy and human approval requirements | 15 Combine evidence, efficacy and policy in a shadow decision | 23 Verify a fully authorized eligible version can be proposed | 31 Block frequency-only elevation and borrowed cross-scope trust |
| Retirement | 08 Define source drift, contest and removal triggers | 16 Invalidate derived guidance and require reviewed reactivation | 24 Retain valid sibling procedures when one expires | 32 Prevent stale instructions returning after a restart or rebuild |

## 82 · Qualification and handoff

All 32 assignments prepare independent checks on `seal81` and historical replay evidence. Use disposable development inputs only. The coordinator runs the approved checks on the frozen candidate; the two final reviewers receive the resulting evidence in fresh contexts. Nobody in this panel edits product behavior or sees confirmation labels.

| Workstream | Input or contract | Verification tooling | Positive control | Failure control |
|---|---|---|---|---|
| Build identity | 01 Reconcile five reference digests and packed entry points | 09 Prepare independent source and package hash traversal | 17 Verify a clean deterministic patch replay from S0 | 25 Detect one changed byte or cross-root import |
| Numeric claims | 02 Inventory mandatory, optional and unsupported claim fields | 10 Prepare raw-row numeric recomputation independent of summaries | 18 Rebuild example intervals and matched IDs from raw shards | 26 Reject missing paired arrays, alias mistakes and reused splits |
| Agent utility | 03 Check custody, power, controls and trial accounting | 11 Prepare first-action and final-state replay receipts | 19 Show a valid correction changes only the intended action | 27 Reject stale handoff, repairs counted as first attempts and oracle leakage |
| Installed surfaces | 04 Inventory platform, client, tier and skill coverage | 12 Prepare packaged activation and citation parity probes | 20 Verify cold start and compact evidence through real entry points | 28 Detect simulated host credit, dropped quote and silent model fallback |
| Retrieval transfer | 05 Reconcile corpus licenses, splits, budgets and model modes | 13 Prepare matched ranking, graph and sufficiency scorecards | 21 Verify real engine paths and unchanged comparator inputs | 29 Reject private tuning signals and post-fix data called unseen |
| Resilience | 06 Audit size, cold-start and five-run measurement contracts | 14 Prepare resource, admission and restore reconciliation | 22 Verify clean reopen and independent support under churn | 30 Detect omitted failures, stale reads and unreported maintenance |
| Distribution | 07 Map shipped artifacts to license, model lock and notice obligations | 15 Prepare offline install and package-content inspection | 23 Verify accessible EN/DE consent and refusal on mounted views | 31 Reject implicit downloads, missing notices and unsupported access claims |
| Integration | 08 Inventory owned paths, unrelated changes and rollback exclusions | 16 Prepare reversible delta, digest comparison and recovery recipe | 24 Rehearse rollback on a disposable copy retaining unrelated edits | 32 Inject checkout drift and prove the live writer would stop |
