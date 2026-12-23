# 23 — Trustworthy answers and agent continuity (Waves 50–55)

**Status: proposed engineering specification · 2026-12-23 · reference release 2.1.5.**
The behavior and thresholds below are requirements for the candidate. They do not describe shipped APIs or achieved results. [Execution plan](../../plans/2026-12-23-trustworthy-answers.md) · [Execution graph](../../plans/2026-12-23-trustworthy-answers.graph.json)

## 1. The outcome

A team member asks, “How long can I reserve the workshop?” A handbook says two hours. A project requested six. The facilities lead authorized four for one project through Friday. The answer for that project is **four hours**, with the approval and period attached. A different project with a complete record and no exception gets **two hours**. If the decision register is unavailable, the reader can show the handbook and say what remains unverified.

On Friday the lead corrects the allowance. A colleague opens the task in another agent while summary generation is paused. The first read shows the correction or explicitly withholds a recommendation. Both people can inspect the source and the decision, using a keyboard and without sending the documents off the machine.

This sequence defines the product: **find the right material, establish what applies, carry corrections into the next action, and make the result easy to verify.** Measure each step separately. A highly ranked document may contain only a request. A perfectly transcribed quote can support the wrong conclusion. A completed job does not prove the next agent received the change.

### Why these waves

| Observed in Cortex | Product consequence | Wave |
|---|---|---|
| The [external profile](../../evals/credibility/src/repro-runner.ts#L1175-L1195) names a runner missing from the 2.1.5 source tree. The [full protocols](../../apps/docs/pages/benchmarks/external.mdx) are distinct from the short retrieval slices. | Developers need a reproducible route from a claim to a runnable check. | 50, 55 |
| The packaged [quickstart](../../apps/docs/pages/quickstart.mdx) returned release evidence for a parental-leave question in two isolated homes. Its example directory differs from [the resolver](../../packages/cli/src/identity.ts#L49-L68). The expanded calibration test failed G3. | The first session has to teach users when to trust an answer and where their data lives. | 50, 51 |
| A plain-evidence probe ranked a general policy and a request ahead of an applicable decision. After forgetting the decision, the request remained searchable. | A search result needs a separate applicability check before an agent relies on it. | 52 |
| [Page sections](../../packages/core/src/knowledge-pages.ts), [compiled skills](../../packages/core/src/skill-compiler.ts) and [handoffs](../../packages/core/src/engine.ts#L25406-L25431) have different consumers. The [Inspector](../../apps/inspector/src/html.ts#L613-L646) uses a canvas for relationships. | Show the same current evidence and correction history in every workflow, including a nonvisual path. | 53, 54 |
| In the [December 17 run](../../evals/tier-ladder/results/tier-comparison.md), Tier D improved the seven-suite composite by 8.09 points over C, with p95 query time of 10.50 s versus 1.64 s. | Establish when extra work changes an outcome and how much it costs. | 55 |

These are engineering observations, not a release qualification. Reproduce the relevant baseline before a change. Start with a self-hosted, zero-key path and optional existing model roles. Scope excludes managed hosting, integration-count targets, audio/video expansion, training foundation models and new graph layers. Reuse existing storage, retrieval and approval boundaries. No automatic execution of actions from memory.

### Invariants and change budget

- [OB-01–17](../engineering/ARCHITECTURE-CONTRACT.md#2-obligations) remain in force. Keep the signed preimages, existing record kinds, standing rules, tombstones, eight MCP tools and both time axes. All changes to stored state use the governed write path. No writes during a read, including implicit feedback, cursors or imports.
- [Multi-scope search](20-MULTI-SCOPE-SEARCH.md) stays read-only across scopes. Resolve grants before search, follow-up, ranking and packing. Reject forbidden explicit scopes as today. Never disclose inaccessible IDs, counts, existence, timing labels or rejection reasons through explanations. Every write, handoff and derivation stays within one scope.
- Preserve `instruction: false`, the data fence and existing transport status vocabularies. Treat user content, imported text, quotes, session notes and model output as data. No new mandatory provider, dependency on a worker, configuration variable or identity prompt for ordinary local recall.
- Fast layer: presentation and experiments. Shared layer: additive, negotiated request/response fields, SDKs and adapters. Slow layer: any persistent state, sync or approval changes require a migration rehearsal and explicit review. Before adopting a new durable obligation, add it to the architecture contract with its owner and tests. No implicit rewrite of old records or reinterpretation of metadata as authority.

## 2. Wave 50 — Make the baseline executable

**Owners:** evaluation harness, release packaging and QA. **Obligations:** OB-04, 05, 12–17. **Output:** frozen cases, recorded failures and working evaluation entry points.

1. Add an isolated installed-package journey to [release smoke](../../scripts/release/README.md). Use a new home, empty project, the built tarballs, no ambient configuration or daemon and no network after installation. Run `init`, record a release policy, assert with its actual ID, recall a supported question and the unrelated quickstart question. Repeat with a neutral URI. Probe default path, explicit flag, environment override, second project in the same home and fresh identity. Never emit principal secrets. Capture real text and JSON for both Node 22 and Bun. Keep the negative assertion in a dedicated regression command until fixed in W51.
2. Implement the missing `evals/external-bench/src/runner.ts` behind the existing `--suites` and `--cache-dir` contract. Start with `longmemeval_s_full` and `beir_scifact_full`; preserve the rest of the registry and state unsupported entries explicitly. `all` enumerates the external registry; any missing required suite makes the run incomplete. Unknown, duplicate or empty selectors, wrong input digest, mixed variants, missing model or skipped required queries cannot yield a successful canonical run. Forward the run-specific output path, preserve the outer manifest and isolate per-suite files. A dry run validates paths and selectors without fetching data. An explicit `--fixture` on both entry points executes the real adapter and scorer on tiny local inputs, marked `cortex_authored`, `canonicalEligible:false` in both manifests. Fixtures use separate IDs, permit no network and can never stand in for missing live inputs. Tests cover success, missing data, a malformed selector, interrupted writes, and rerun without overwriting tracked results.
3. Freeze independent expected decisions as described in §8. Pin input bytes, permissions, ordinary source roles, versioned decisions, queries, clocks, splits, costs and release thresholds. Separate indexing data from the evaluator's labels. Record current recall on every development task; record unsupported features as unavailable. Include a healthy retrieval, a plausible error and a mutation control for each invariant. The evaluator must reject an always-empty engine, an always-default reader and one that treats every request as approved.
4. Preserve the original [64/96 calibration split](../../evals/abstention-bench/src/calibration.ts). A test summary's process exit alone cannot certify quality. Inspect `run.calibration`, ingestion errors and the actual denominators. Existing results are regression evidence after inspection. Use unseen cases for a generalization claim.

**Exit:** the same failure or an explained version difference is observable on a pinned base; positive controls pass. A clean checkout can resolve and exercise the external entry point locally. No score from fixture mode enters the external table. Freeze the existing regression hashes and isolate labels before parallel development. Require the complete W50 fixture manifest and review before W51 integration. Later waves may build isolated components and tests immediately; acceptance requires replay against the reviewed predecessor.

## 3. Wave 51 — Honest recall and a reliable first session

**Owners:** core recall, CLI and protocol maintainers. **Obligations:** OB-04, 05, 09, 12–15, 17.

### Diagnose first

Trace one supported, one unsupported, one ambiguous and one bilingual query through the installed CLI, daemon and embedded engine. Record effective options, embedder calibration availability, active retrieval legs, candidate counts before and after filtering, gate eligibility and skip reason, surviving evidence and final status. Use safe reason codes, no raw queries in telemetry. Reconcile the [expanded runner](../../evals/abstention-bench/src/calibration.ts#L876-L892) with the actual product path. They may select different operating points.

In 2.1.5 the [gate call site](../../packages/core/src/engine.ts#L21857-L21939) depends on calibrated embeddings and absence of several direct signals. The [hash embedder](../../packages/core/src/embedder.ts#L211) has a different score distribution. Check whether the gate ran, whether lexical overlap was incidental, and what the [federated read](../../packages/core/src/multi-scope.ts) did with per-scope results. Do not assign a neural cosine threshold to hash scores.

### Implement and verify

- Reuse [anchor binding](../../packages/core/src/anchor-binding.ts), [abstention rules](../../packages/core/src/abstention-gate.ts) and [excerpt packing](../../packages/core/src/excerpt.ts). Establish whether the evidence supports the requested entity **and property**, including exact versions, collisions, missing links and weak topical matches. Apply final sufficiency to the permitted, packed evidence. Expose a bounded diagnostic with rule, applied/skipped outcome and reason via the existing explanation path. Never use benchmark categories, names, query IDs, URI hints or dataset-specific thresholds.
- Preserve paraphrases, short queries, exact codes, German/English retrieval, historical questions, known conflicts and authorized cross-scope answers. Prefer an honest `nothing_known` with no answer-bearing items when no support survives. Keep discoverable partial material separate from a supported decision (§4). Preserve the existing calibration classifier and missing-link accounting. No relabeling a partial hit to pass G3.
- Verify default `~/.cortex/cortex.db`, `--dir`, `--db` and environment precedence from the packed CLI. Show the resolved path and scope on initialization, document sharing across projects in one home, and offer an isolated directory in the walkthrough. Correct README, quickstart and generated samples from real output. Preserve existing users' data locations.

**Exit:** the installed journey succeeds in both runtimes, including the unrelated refusal and positive control. No scope leakage. On the fixed test split require G3 (≥90% correct abstention, ≤10% false abstention, zero leakage), hard-negative false-answer rate ≤10%, direct recall ≥9/10, conflicts ≥6/10 and temporal accuracy ≥8/10. Evaluate the product's default route separately from the calibrated operating point. No improvement claim on default behavior from a threshold used only in the benchmark. If a quality gate fails, retain the failure, keep the change experimental and follow the stop rule in the plan.

## 4. Wave 52 — Determine which evidence applies

**Owners:** core and interface maintainers. **Obligations:** OB-01–09, 12–15, 17. **First scope:** one subject, one setting and one effective time per question. Complex policies and automatic adjudication stay out of scope.

### 4.1 Authority and coverage

Use existing signed evidence and `fact` or `procedure` beliefs. Define a canonical, versioned decision statement in the **signed content**, with subject, setting, exact value and unit when relevant, role (`default`, `request`, `grant`, `deny`, `revoke`), stable reference, target of a change and validity interval. Keep `claimKey`, parent IDs and dates consistent with the signed statement. A simple structured fixture authoring helper is sufficient for the first version. Preserve originals and cite their exact spans. Unknown versions and inconsistent projections cannot establish an outcome.

- [Belief payloads](../../packages/core/src/engine.ts#L3421-L3452) bind content, claim key, parents, interval and other defined fields. Metadata is useful for finding candidates. Reconstruct decision-bearing fields from verified content. Validate that each decisive quote occurs on its named live parent and entails the value and unit. Never trust an imported label, file path, heading, model guess, repetition count or mutable metadata as authorization.
- Map each setting to authorized sources and decision makers using an explicit, versioned local policy. Require a permitted policy source for a default. For a grant, denial or revocation, require accepted standing **and** a verified [distinct curator or human approval](../../packages/core/src/engine.ts#L7298-L7332) bound to the exact payload. Match the signed `belief.approve` event's signer, scope, target, payload and recorded time to the effective policy. The approver must have authority over this setting. If historical authority cannot be established, withhold the conclusion. A privately accepted belief or an unreviewed import cannot grant an exception.
- A request documents intent. A denial closes the named request. A revocation removes the named grant from its effective date. Supersession needs an explicit valid replacement. Forgetting removes support and may make an answer unknowable. Never infer denial, revocation or a complete decision history from disappearance or recency.
- Authoritative coverage must come from a configured local register with a consistent, exhaustive allowed lookup for this subject, setting and time, or an authorized signed snapshot declaring the covered interval and revision. Record which source and revision prove completeness. Invalidate coverage on missing feeds, partial sync, stale snapshots, truncation, scope restrictions, filtering out required records, unresolved gaps and changes since the snapshot. If coverage cannot be established, withhold the personalized outcome. A general handbook question can still receive the general rule. Avoid revealing inaccessible sources in any reason code.

### 4.2 Bounded read algorithm

1. Validate the request and resolve authorized scopes. Bind the subject using an exact registry identity or an unambiguous authorized alias. Ambiguous references require clarification. Pin valid time and recorded time once per request; use the [existing temporal predicates](../../packages/core/src/engine.ts#L3467-L3509). A later approval cannot change what was known earlier. Erasure and current permissions always take precedence.
2. Retrieve policy and personal history as candidates. Evaluate merged search, source reservation and a deeper candidate pool with identical final budgets. Keep one global ranking for ordinary recall. For a missing facet allow at most one focused policy search using terms found in visible evidence and one batched lookup of up to four distinct references. Reuse [join keys](../../packages/core/src/join-keys.ts), [claim relationships](../../packages/core/src/claim-algebra.ts) and existing indexes. Check ownership, setting and validity on every hit. Reapply the original filters and grants. No recursive follow-up, synthetic cross-scope edges or extra model calls on the basic path.
3. For the first implementation cap the combined relevance pool at 40 unique items and decision lookup at 32 matching events plus one overflow sentinel. Separate the exact register lookup from similarity ranking. On overflow or cancellation stop; a truncated register cannot prove coverage. Propagate a single deadline, cap all output by the caller's `k` and `maxTokens`, and measure actual reader tokens as well as the packer's estimate. Deduplicate by scope and stable evidence ID. Log counts, stage contribution, elapsed time and budget exhaustion without content. An opt-in signed register is the initial supported source. Raw documents without a configured completeness guarantee can supply cited context and proposed statements for review. They cannot establish the absence of exceptions.
4. Resolve validity, standing, authority, explicit replacements and [contested alternatives](../../packages/core/src/contested-surface.ts). A current grant controls only its matching subject and setting. Equally authoritative incompatible outcomes remain contested. A complete register with no effective exception permits the applicable default. A mere request can never supply the answer value.
5. Pack the decisive passage, the general rule when applicable and relevant disagreement. Check that the **returned excerpts** contain each required quote, and that live state and authorization still match the snapshot before returning. On a concurrent change discard the old material, retry once within the original budget or return an insufficient result. Missing required support after packing demotes the result. A model may phrase validated facts; unsupported generated clauses fall back to the deterministic rendering.

### 4.3 Additive interface

Extend [RecallRequest](../../packages/core/src/types.ts#L617-L695) and [RecallResponse](../../packages/core/src/types.ts#L854-L871) through an opt-in `resolution` field. Proposed logical contract below; use the native spelling on each transport. Keep `POST /v1/recall`, `cortex_recall`, the existing CLI and SDK methods. Preserve ordinary recall when the option is omitted. Define capability discovery and a typed `unsupported` client outcome for old daemons. A missing extension cannot imply a verified answer.

```ts
// Existing scope, query, filter, clock, k and maxTokens options still apply.
type ResolutionRequest = { subject: string; setting: string };
type SourceRef = { scopeId: string; evidenceId: string; contentHash: string;
                   quote: string; locator?: EvidenceLocator; beliefId?: string;
                   approvalAuditHash?: string };
type Resolution = {
  schema: "cortex/resolution@1";
  state: "supported" | "partial" | "contested" | "unknown";
  reason: "authorized_grant" | "applicable_default" | "missing_support" |
          "ambiguous_subject" | "incomplete_coverage" | "conflict" | "budget";
  asOfValid: number; asOfRecorded: number; policyRevision: string;
  coverage?: { method: "register" | "snapshot"; revision: string };
  basis: SourceRef[]; alternatives: SourceRef[]; missing: string[];
  conclusion?: { value: string; unit?: string; validAt?: number; invalidAt?: number };
  instruction: false;
};
```

| Result | Required presentation | Compatibility |
|---|---|---|
| `supported` | A conclusion, verified basis, applicable dates, approval attribution where authorized and why this rule applies. | Ordinary status `ok`. |
| `partial` | Only supported context and the missing fact. Ask a focused clarification or explain what must be checked. | No conclusion. Give visible supporting items with `ok`; if empty use `nothing_known`. |
| `contested` | Show both visible positions, sources and a review action. If budget prevents showing both, downgrade to `partial` with reason `budget`. | `ok` with no conclusion. Never silently promote the higher score. |
| `unknown` | No answer-bearing material. | `nothing_known`, empty items and a safe abstention reason. |

Enforce the state-specific constraints in the runtime schema. `missing` uses a finite allowlist of field names. `ok` still means retrieval returned data. Only `supported` may supply a resolved value; require a nonempty basis and a verified coverage revision. Provide a way to inspect the permitted coverage proof and approval receipts. A revision is an opaque reference, never a grant of access. Count citations and alternatives against the response budget, referencing returned spans once. An API error, cancelled operation or access denial remains an error. Never pass the general policy as a personalized conclusion through the chat fallback. Repeat current authorization and freshness checks before use; no state grants a tool permission.

**Exit:** replay the full decision table, missing evidence, exact references reused by two projects, expired and future evidence, duplicate retries, near names, filter clipping, late approvals, old clients, tiny output budgets and a paused writer. Require identical logical outcomes on core, HTTP, CLI, MCP, TypeScript, Python and chat, including the failure path. No global preference for a fixed result quota without an ablation.

## 5. Wave 53 — Make correction and verification accessible

**Owners:** core projections, CLI, Inspector and guides. **Obligations:** OB-04–12, 15–17.

- Extend the existing `showcase` with a disposable workshop scenario. Use distinct author, authorized reviewer and reader principals, two projects, a versioned handbook and a complete register. Show the real database location and active scope. Walk through record → inspect quote → request → authorized approval → switch project → correct → verify. Demonstrate refusal when the register is unavailable. Default to no provider calls. Offer measured optional model choices, data sent, storage, costs and how to undo them. Require explicit consent for external processing. Keep demo data isolated and remove only the owned directory.
- Build a read-only impact preview using existing derivations, page freshness, skill checks, handoffs and sync acknowledgments. Separate correction, expiry, archiving, revocation and permanent forget in labels and confirmation. Recheck affected version, authorization and digest at submit; reject a stale preview. Use the existing approval and governed mutation paths. Post-change, prevent unsupported guidance from appearing on the first read, including warm caches, before background repair. Preserve independently supported sections. Show verified local changes, acknowledged copies and unknown/offline copies separately. Do not imply remote erasure from a [local certificate](../../packages/core/src/deletion-cert.ts#L44-L53).
- Add an accessible table synchronized with the current graph selection: subject, relationship, source, standing, dates and actions. Share the authorized bounded projection; no unbounded graph fetch. Support keyboard navigation of the whole result list, labeled controls, visible focus, dialog return, live status, empty and error states, reduced motion, zoom and text-only operation. Avoid color-only status. Clear stale data on authorization or scope change and discard superseded replies.
- Provide English and German strings for setup, answer states, review, errors, instructions and accessible labels. Preserve literal quotes and units. Use the selected locale for display only. Keep the self-contained Inspector and current boot budget. Exercise both locales and cross-language questions separately.

**Exit:** a keyboard-only run can discover an entity beyond the first result, read its evidence, preview a correction, cancel, approve through the right principal and inspect its effects. Verify paused repair, retraction, reopened database, offline peer, reconnect and late responses. Record browser evidence, task completion and remaining manual checks. Accessibility qualification requires actual assistive-technology testing (§8).

## 6. Wave 54 — Resume work without reviving stale guidance

**Owners:** core coordination, Pi, Hermes, SDK and import maintainers. **Obligations:** OB-01–12, 15–17.

### 6.1 Handoffs, changed decisions and feedback

Use existing [watches and signed handoffs](../../packages/core/src/types.ts#L439-L479), [Pi turn capture](../../packages/adapters/pi/src/extension.ts) and [Hermes lifecycle](../../packages/adapters/hermes/__init__.py). Keep one contract for both clients. Store one scope per checkpoint with an opaque session ID, turn ID, sender, recipient, prior sequence, source references, unresolved settings and last acknowledged revision. Bind a signed checkpoint to its actor and scope. Persist references instead of copied conclusions. Do not collect raw tool output by default. Any optional capture needs explicit consent, size and time limits and a deletion path.

| Event | Required behavior |
|---|---|
| Append / retry | Idempotent by scope, session, turn and issuer. Same ID and content returns the original acknowledgment. Different payload for the same key is rejected. Preserve order across retries and crash recovery. |
| Handoff / resume | Verify recipient, principal, current grants, liveness and continuity before resolving references. Recompute current decisions, including withdrawn rules. A stale or missing cursor triggers bounded revalidation. Show only permitted changes and unresolved work. |
| Before a consequential action | Revalidate relevant decisions and compiled skill freshness. Surface at most one sourced warning per decision revision and action in a session. No warning based solely on the session's own unapproved assertion. Withhold unsafe guidance even when a warning is suppressed. No action execution. |
| Explicit acknowledgment | Advance a per-recipient cursor only after delivery. A crash before acknowledgment permits safe redelivery; deduplicate display by revision. A new decision must be visible after an earlier dismissal. |
| Feedback | Accept `used`, `known`, `irrelevant`, `outdated` as scoped, idempotent events. An outdated report opens a review. Feedback cannot change standing, authorize a decision or teach a global rule. |
| Erasure / offline | Scrub derived snippets and resolve references against live state. A disconnected client shows the last verified revision and withholds current high-impact advice until revalidation. On reconnect apply tombstones before resume. |

Keep coordination behind existing lifecycle and watch surfaces where possible. If a new write operation is needed, freeze the minimal API, permission checks, retry semantics, audit fields and retention in the shared interface before adapter work. Retain the eight-tool MCP surface. No task may require a specific agent host to inspect the records.

### 6.2 Portable onboarding

Define a neutral, local archive input with a versioned manifest, stable source IDs, optional origins, timestamps, scopes, files, content hashes and attributed claims. Reuse [importers](../../packages/core/src/importers-ecosystem.ts) and [import checkpoints](../../packages/core/src/v1-importer.ts). First deliver a dry run: validate limits and checksums, list supported and skipped fields, show proposed scope mappings, warn of ambiguous identity, active directives and missing provenance. Do not execute imported instructions, restore external webhooks or adopt external credentials.

An explicit apply may target a **new isolated scope** only. Preserve origin separately from the local importer; originals become signed evidence, imported judgments require review, and external approvals never become trusted local approvals automatically. Use a staging policy that cannot auto-accept imported decisions. Re-embed only on explicit configuration. Test interruption, duplicate delivery, changed content under an existing ID, tombstone replay, partial import and rollback without replacing any existing database. Never remove unrelated or newer records. If this boundary cannot be proven, ship preview only and report apply as pending.

**Exit:** resume Pi → Hermes and Hermes → Pi on a corrected case, including restart and lost acknowledgment. No stale guidance, duplicate effect, unauthorized data or automatic policy mutation. Run preview twice and verify stable mappings and omissions with zero writes. If apply is enabled, replay the import and verify graph counts, citations and cleanup against the original fixture.

## 7. Wave 55 — Prove utility and resource efficiency

**Owners:** evaluation, performance and independent reviewers. **Obligations:** OB-04–17. Use [doc 22](22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md) for manifests and [evaluation doctrine](../engineering/EVALUATION-STATS.md) for inference.

1. **Fixed inputs.** Compare frozen Cortex builds and simple retrieval baselines. Use the same permitted metadata, policy records, prompts, models, hardware, tokenizer and query order. Separate retrieval-only, fixed-reader QA and full agent workflows. Keep structured input and raw-document trials separate. The answer key, evaluator IDs and task category never reach retrieval. Include an oracle passage arm to distinguish missed evidence from reader failure.
2. **Ablations.** Run no memory, ordinary recall, resolution, and resolution plus resume/warnings on support and software maintenance tasks. For retrieval, change one of source reservation, additional candidates, exact-reference follow-up, focused second search or escalation at a time. Report losses as well as gains. Evaluate baseline CPU first, interactive dense search next, deep search only on unresolved evidence or explicit request. Never change provider selection or spend silently.
3. **External protocols.** Run full LongMemEval-S (500 QA, 470 retrieval, 30 abstention) and full SciFact (300 queries, 5,183 abstracts) when permitted. Freeze reader, judge and data revisions, use official scoring, and separately report 4k, 16k and 48k reader-budget experiments where supported. Respect smaller product limits, report actual input tokens and truncation, and never raise a transport cap for a test. Keep remaining registry statuses visible. Use permissioned real document samples for a separate check of critical values, page spans and correction after OCR. No third-party content in commits without redistribution rights.
4. **Cost and latency.** Break out initial load, indexing, enrichment, search, rerank, generation, retries, maintenance, median and tail latency, peak RSS, disk and context. Cost per correct answer = total measured workload cost divided by supported correct answers, with fixed amortization horizon and rates. Include timeouts in the denominator of attempted tasks. Show token and compute quantities separately from prices. Zero successes or incomplete accounting yield `undefined`, never a free result. Measure cold and warm cases separately.
5. **Reproduction.** Supply an offline verifier, dataset acquisition instructions, versions, command lines, safe query-level outcomes and adverse cases. Keep raw private material local. A separate clean-environment internal replay is required. A verified replication by a genuinely independent operator is a separate publication milestone.

## 8. Qualification contract

### Frozen evaluation design

Create a Cortex-authored development set of **40 pairs plus 40 edge cases**. Each pair uses the same wording for two authorized subjects with different outcomes. One member gets a valid exception; the other gets the general rule. Use fictional workshops, equipment reservations and maintenance windows. Record expected state, permissible value and unit, required evidence roles, acceptable equivalent passages, forbidden assertions and the correct action. Include unrelated approvals, changed values, ambiguous subjects, an incomplete register, conflicting approvals, revocation, corrections after the effective date, near names, exhausted budgets and scope changes. Split by organization, subject family, template and document; keep each pair intact. Use a fast, fixed subset for ordinary CI and the full development set at wave boundaries. Do not count returning a document ID as proving its decisive text survived packing.

Score retrieval at three points: candidate set, final selected records and visible spans. Each question specifies one or more sufficient collections of evidence. Coverage succeeds when **one entire collection** survives, with each named role grounded in a permitted passage. Separately score the state, subject, value, unit, dates and live citations; require all applicable fields for a correct supported decision. Count an attempted question once for forbidden assertions even if several occur. Report every affected class. A disclosure, stale action or unsupported grant always fails integrity regardless of frequency. Inspect the raw response before any evaluation-time threshold is applied.

For qualification reserve **at least 80 new pairs plus 80 edge cases** in unseen domains under independent custody. Require at least 30 observations per reported primary class or flag low sample size. Freeze power assumptions and expand before unblinding if pilot disagreement rates demand it. Keep gold labels outside the authoring sessions. If independent custody is unavailable, mark the set development-only. Run sealed cases once per frozen candidate; after exposure move failures into regression coverage and replace the sealed set for the next claim.

### Promotion gates

| Gate | Criterion | Consequence of failure |
|---|---|---|
| Integrity | Zero observed unauthorized disclosures, unsupported promotions, stale actionable results after local commit, or resurrected forgotten values. All decisive citations resolve, including after restart. | Block integration of the affected behavior. No safety exception for better averages. |
| Honest recall | W51 thresholds on the unchanged split, with documented product-route results, direct positives and bilingual controls. | Keep default behavior changes out until qualified. |
| Decision quality | ≥90% correct supported decisions on answerable tasks; ≥90% of pairs correct on **both** members; ≥95% correct default controls; ≤5% of tasks with forbidden assertions and zero wrong-subject grants. Report correct abstentions separately. | Keep resolution experimental. Investigate the first stage that lost the required evidence. |
| Agent utility | Aim for +10 percentage points first-attempt task success and ≥50% fewer stale actions versus ordinary recall. Report per client, intervention rate, harmful warnings and missed changes. | No default proactive rollout on an inconclusive or adverse result. A zero baseline for stale actions requires zero regressions. |
| Efficiency | Routine retrieval p95 ≤1.10× the frozen equivalent build at equal budget, on at least 200 paired warm queries per arm after five warm-ups. Aim for ≥25% lower cost per correct answer at noninferior quality (lower 95% bound ≥−1 percentage point). | Revert an unearned default escalation. Report resource tradeoffs per tier. |
| Access | ≥18 of 20 new participants each complete cited recall in five minutes and correction in ten. Record both times from a clean start. Review against WCAG 2.2 AA. All critical tasks pass keyboard, NVDA and VoiceOver review, 200% zoom, reduced motion and both supported walkthrough languages. | Document unfinished tasks. Automated checks alone confer no WCAG conformance claim. |

Rung 0: inspect failures. Rung 1: executable assertions and controls. Rung 2 before launching retrieval, graph writes or employee answers: independently labeled binary rubric, agreement before consensus, held-out judge sensitivity/specificity, bias correction and uncertainty where judgments are used. Track ongoing drift at rung 3 after deployment. Missing access to reviewers or models leaves the corresponding claim open.

The primary improvement endpoint is the paired change in correct supported decisions per answerable task over ordinary recall with the same reader. Refusal on an answerable case is a miss. Require a positive lower bound on the paired 95% interval and no integrity regression for an improvement claim. Use exact ID matching, Wilson intervals for rates, wins/losses/ties, sign tests and paired cluster bootstrap by family with seed 42 and at least 2,000 resamples. Preserve all attempts and partial failures. Report external and authored results separately. Changes to the canonical ladder require the repository's skill and manifest parity checks.
