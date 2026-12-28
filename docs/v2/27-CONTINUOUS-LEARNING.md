# 27 — Continuous learning from governed evidence

**Proposal · 28 December 2026 · Waves 89–98 · implementation not started.**
[Execution plan](../../plans/2026-12-28-continuous-learning.md) · [Assignments](../../plans/2026-12-28-continuous-learning.slots.md) · [Graph](../../plans/2026-12-28-continuous-learning.graph.json) · [Obligations](../engineering/ARCHITECTURE-CONTRACT.md#2-obligations)

## 1. The decision

**Make the second session useful without asking the user to maintain a knowledge graph.** A user should be able to share one event, see exactly what Cortex learned, correct it, and watch a fresh agent apply the correction with a citation. This should work on a laptop, with a stopped worker and with a different client tomorrow.

Start with three things we can observe today: interrupted work can stick, a host turn has no single installed path to a maintained answer, and a page can accompany a query it cannot answer. Fix those boundaries before increasing model spend. The first useful milestone ends at **93**: one installed, offline, self-correcting workflow. Synthesis, proactive help and broader distribution earn separate decisions. A passing probe of an exported helper is insufficient.

### One development story

A dispatch team asks **“Where should we route tonight's parcels, and why?”** Use an explicitly bounded register of depots, a team policy and a named shift timezone. The test clock, author identities and allowed actions live in the fixture. Keep this story out of confirmation data.

| Event | What the user or independent checker must see |
|---|---|
| A signed operating note names Blue for ordinary parcels. A teammate opts in to save a turn saying Green is under consideration. | A verified quote for Blue. The conversation is attributable to its speaker, never a policy change. The same turn delivered twice supplies one root. |
| A curator accepts a new exception for refrigerated parcels at Green, effective 18:00, recorded 18:12. No old source was touched. | At 18:15 a fresh client routes refrigerated parcels to Green, ordinary parcels to Blue. With the worker stopped, it must withhold the old exhaustive answer immediately. Show both sources or a precise gap. |
| Ask at valid time 18:05 with recorded cutoffs 18:10 and 18:15. | The first lookup cannot know the exception. The second can. An unrelated depot with the same name in another scope cannot affect the answer, count or timing explanation. |
| Add a conflicting instruction, then revoke the exception between lookup and edit. Kill and restart the host. | Preserve dissent; do not choose by recency alone. Revalidate at use, change only the affected route, and retain the valid sibling. An expired worker returning late cannot republish Green. |
| Forget the saved turn, replay its delivery, rebuild and restore; then ask about theater schedules. | No deleted text, inferred preference or orphan citation; the independent policy survives. The unrelated lookup returns no page text. The operator can explain why each item was retained, withheld or removed. |

Also test a personal preference expressed by two speakers, an incident timeline with a late log, a source file temporarily unreadable and a code change after compaction. A source's language, speaker, reporting agent and approving principal are separate properties.

## 2. What the current build tells us

Baseline: `838be72490911a134c9020a334320db5ee42e0c5` (2.3.4). The first three rows are **local, single-process observations** from disposable Core stores, Bun 1.4.4, fixed clock, no model. [Replay instructions](../../plans/2026-12-28-continuous-learning.md#2-replay-the-development-observations) include positive controls. They establish behavior at this boundary only.

| Evidence | Consequence for priority |
|---|---|
| A 1,000 ms claim blocked a second worker as expected. After close, +1,001 ms and reopen the second worker still got `work_order.already_claimed`; the original late submit returned `done`. `gateway.ts:tryClaimWorkOrder` requires `open`; `engine.ts:submitWorkOrder` checks owner but lacks a generation check. | **P0:** recover work and fence the actual write, not just the final status. |
| `captureSessionTurns` rejected explicit denial, accepted one turn, skipped identical replay, then inserted changed text at the same index. No evidence or work order was created. `p65-session-capture.ts` includes content in the key. | **P0:** distinguish retry from revision and staging from permission to promote. Preserve explicit staging alone. |
| Two beliefs, `k=1`, `maxTokens=256`: no blocks before manual consolidation and refresh. Afterwards both topics were in `livingBlocks` for either topic **and** for `nothing_known` with zero items. `engine.ts:attachLivingBlocks` projects by scope. | **P0:** enforce request relevance, membership freshness and the answer budget on every visible channel. This observed a same-scope side field, not a cross-scope disclosure or a measured model error. |
| `/v1/pages` uses `knowledge-pages.ts` section beliefs. `refreshLivingPage` writes a separate snapshot and `collectLivingPageObservations` scans beliefs. The integrated `p65-learning-lifecycle.test.ts` calls capture, promotion, consolidation and refresh explicitly. The server's continuity append carries a signed checkpoint. | Connect these owners. No second transcript database, independent acceptance policy, or parallel wiki. Prove reachability through installed callers. |
| `recordWatchEvents` covers additions/assertions; `p60-brief-refresh.ts` follows known dependencies. `folder-feeder.ts:runSync` can skip before `seen.add` then iterate missing paths for removal. | Treat new matching evidence, incomplete enumeration, withdrawal and permission loss as different events. Confirm path-specific behavior before changing it. |
| `packages/sdk/src/http.ts` carries both clocks; the convenience path in `facade.ts` forwards only valid time. `engine.ts:recall` accepts a verifier callback. A function cannot travel in a JSON request. `demos/cortex-chat/src/researcher.ts` owns a separate research loop. | Specify capabilities and a common client contract before adding another way to ask questions. |

**Historical evidence, not measurements of this proposal.** See the [release and evaluation checkpoint](../../.cortex/checkpoint.md). Re-establish every decision baseline on frozen bytes.

- LongMemEval-S: reported session recall at five **0.973652** on 470 answerables; strict empty **14/30**. At verifier confidence .75 the corresponding results were **0.947057** and **27/30**, with 16 additional false abstentions, 10 on full support. None of the six stored operating points met a one-point loss budget. The local `wave84-longmemeval-s-500q.json` integrity note reports mixed rendering: 370 answerables used standard session text, with upstream ID prefixes cited in 38/351 verdict reasons. Retire this set from threshold selection; uniformly mask identifiers and measure reader answers separately.
- The local `wave87b-holdout-pass3.json` records **20/24** worlds correct on all three trials, **0/12** episodes in the compacted-handoff family. A later recall repair reached four affected worlds. That does not rerun the agent, the edit or the hidden checker. Reuse these as regressions only.
- The 2.3.4 calibrated 352,342 × 2,048 synthetic probe recorded **25.0 s** cold, **353–366 ms** warm and up to **4,415 ms** for health. This is a specific capacity warning, not a general service percentile. Separate cold start, queue wait, search and model time.

## 3. A single path through the system

Apply OB-01–17 throughout. Proposed OB-18–21 define additional obligations. Core owns policy, retrieval and derived state. Hosts translate lifecycle events. A worker may propose; only a current, authorized `WriteGateway` transaction publishes. No mandatory model, remote service, background process, download, new environment switch, MCP tool or paid account. The direct record → recall path remains usable independently of the learning service.

```text
host event → purpose check → staged turn or direct evidence → current signed evidence
                                  │                              │
                       explicit promotion only          committed change + work intent
                                                                 ↓
                       scoped approval ← cited proposal ← bounded worker
                               ↓
                current beliefs + membership → maintained page sections
                               ↓                         ↓
                 authorized recall → complete proof → answer or specific stop
                                                       ↓
                       optional outcome ← host action after revalidation
```

The following shapes are **proposed deltas**, not shipped SDK calls. Use existing record types and casing conventions. Negotiate extensions before sending them; distinguish `unsupported`, `denied`, `incomplete` and `empty`. An older endpoint may still serve ordinary reads. Never silently drop a requested restriction, downgrade consent, infer a grant from an install, or retry an unsupported learning write as a raw record.

### Minimum installed contract

| Host intent | Proposed binding and observable result |
|---|---|
| Discover | Add optional `learning` to `GET /v1/continuity/capabilities` with supported schema IDs, individual operations, limits and effective local/remote modes. Capability means implemented, never authorized. Absent means unavailable. |
| Configure | Extend `PATCH /v1/scopes/:id` with `learning_profile`, `expected_revision` and `dry_run`. Return the effective diff and policy revision. Preview reads only; stale revisions conflict. Read back through the ordinary scope endpoint after restart. |
| Save a final turn | Proposed `POST /v1/continuity/events` accepts one scope and producer-bound session, expected sequence, purpose and bounded events. Each receipt returns event ID, accepted sequence, `staged`, `duplicate`, `rejected` or `revision_required`, and a safe reason. Identity and grants resolve server-side. This is distinct from signed checkpoint `append`. |
| Promote | Proposed `POST /v1/continuity/promote` accepts event references and the expected source revision, never another copy of the text. Return one evidence ID per admitted root and any pending work ID. Acknowledging storage does not imply consolidation, acceptance or page readiness. |
| Observe or control work | Extend `POST /v1/work` for version-aware claims, guarded completion, retry and cancellation. `GET /v1/jobs/:id` exposes scoped progress, disposition and a retry hint. Reject stale generations before invoking any mutation. |
| Maintain and ask | `POST /v1/pages` accepts an optional question definition. A guarded `PATCH /v1/pages/:slug` previews or requests refresh. `GET /v1/pages/:slug/freshness` reports the covered revision and any gap. Extend `POST /v1/recall` with optional `page_slug`, `reference_time`, `time_zone`, `event_interval`, `labels` and `source_context_tokens`; the wrapper composes an answer locally. |

Bound the first event batch to 32 events and 64 KiB of admitted UTF-8 data. Validate envelope limits, identity and scope before any effect. Reject invalid envelopes atomically; for a valid ordered batch, acknowledge only a committed contiguous prefix and stop at the first invalid event. Retry from the returned cursor. An unknown or forbidden reference reveals no content or counts. Separate a revision conflict from an exhausted work queue with the existing typed conflict and backpressure conventions. Freeze wire fixtures and old-client expectations before implementation.

### 90 · Work that survives interruption

Extend SQLite `work_orders`, `WriteGateway`, `CortexEngine`, `packages/worker` and the existing jobs projection. Add durable `generation`, `attempt`, `nextEligibleAt`, `failureCode`, input revision and a unique scoped effect key. Prefer an additive side table if needed for old records. A work order contains references and policy versions, never a second raw payload. Commit the work intent in the **same transaction** as the source change. A lost queue notification is harmless. No model call inside a write transaction.

| Transition | Required condition and effect |
|---|---|
| Enqueue or coalesce | Key by scope, operation, target and input version. Collapse retries; merge pending ranges to the highest committed watermark. A write during a claim schedules a successor, never mutates the claimed snapshot. |
| Claim or reclaim | Atomically take an eligible open order or a claim with `expiresAt <= now`. Advance generation and attempt even for the same principal. Read a bounded, indexed page ordered by eligibility, age and ID. Reserve fair service for a quiet scope. |
| Publish | In one transaction recheck scope, policy, consent, owner, generation, expiry, input revision and tombstones **before any effect**. Publish changes, result, audit and completion once. A repeated successful submission returns its original receipt; changed output with the same key conflicts. Discard stale proposals and schedule current work only if needed. |
| Fail, cancel or retry | Distinguish transient failure, permanent rejection and cancellation. Default experiment: three total attempts, waits of 1 s then 4 s; expired claims consume attempts. Terminal failure stays `failed`, never `done`. An authorized explicit retry creates a linked attempt; cancel fences in-flight publication. |

Preserve legacy successes, IDs, audit and ordinary work types. Prove a pre-upgrade client can finish **its own unexpired, unreassigned** legacy order; otherwise require upgrade before enabling recovery. An unversioned submission cannot complete reassigned work. New operation kinds require a capable worker; rehearse mixed versions before rollout. At capacity, reject optional capture before acknowledging it, or persist a bounded dirty-range marker for resumable work. Never delay a withdrawal or report a dropped event as learned.

### 91 · Consent, identity and changing sources

Use `continuity.ts` for delivery, grants, recipient and acknowledgment; `SessionCaptureManager` for optional bounded staging; `recordEvidence` for evidence. A checkpoint's `sourceRefs` are not a transcript. Retain checkpoint signatures and the existing optional tool-output commitment. Do not route host events through two independent automatic writers. Trace Pi `onTurnEnd`, Hermes `sync_turn` and adapter `turnEnd` into the same decision before enabling any new default.

- **Scope profile:** preview, apply and read back versioned defaults for capture retention, permitted purposes, brief definitions, labels and work ceilings. Defaults can only narrow operator policy. Effective permission is the intersection of caller, scope policy, purpose grant and current host choice; denial wins. Scope policy changes use audited `updateScope`, including MCP `set_policy`. A profile cannot import principals, approvals, credentials, endpoints, content or consent. An identical reapply makes zero writes or jobs. Unknown mandatory fields reject the whole change.
- **Admission:** distinct permissions for checkpoint, save raw turn, promote evidence, learn outcomes, share and external inference. Missing or expired permission stops that effect before queueing, logging, embedding or calling a provider. Allow references-only operation. Apply configured local reject/minimize rules to text, tool arguments, outputs, attachments and metadata before persistence or egress. Sign only admitted bytes, mark transformed evidence, verify quotes against those bytes. Never rewrite signed imports or weaken rejection checks: accept intact or refuse. If coverage is unknown, block the protected path. Report reason counts without matched values.
- **Event:** bind `(scope, producer, session, eventId)` to a canonical digest of the admitted role, optional opaque speaker, event time, sequence, content and tool references. Distinguish user, assistant, tool and unknown; never infer speaker authority. Same key and digest replays the acknowledgment; a different digest requires an explicit revision of the prior event. Persist a contiguous cursor; return the missing range on a gap without advancing past it. Handle concurrent append, streaming completion, restart and partial batches per event. Only final, consented messages can enter learning. No implicit promotion on TTL. Revoke pending use immediately; offer separate deletion of saved turns and derived evidence subject to existing policy. Retrying a forgotten turn cannot resurrect it.
- **Source changes:** bind external source ID, revision, selector and verified text or page/cell/time span. Reuse `p77-sync-reconcile.ts` semantics for folder and Git feeds. A parse failure, cap, partial listing or cancellation is not deletion. Retain prior evidence with explicit freshness uncertainty; withhold current-only conclusions if needed. A complete authoritative absence or explicit deletion follows existing withdrawal policy. Permission loss immediately denies display. A changed span creates a new revision; unchanged chunks keep identity and need no re-embedding. Test moves with changed headings and same-named files in separate scopes.

### 92 · From evidence to maintained answers

**One authoritative section, one disposable projection.** Keep `page:<slug>#<sectionKey>` summary beliefs and their derivations in `knowledge-pages.ts` authoritative. `p65_consolidated_observations` is proposal state; `p65_living_pages` is a rebuildable rendering. Neither grants standing nor supports another page. Page-to-page dependencies remain forbidden transitively. Existing manually authored sections stay manual. An automated refresh cannot overwrite them.

1. On a committed change, identify affected `(scope, subject, attribute, context, time interval)` groups. Include source revisions and explicitly bound speaker for preferences. Separate a user's preference, an agent's experience and a team policy even if wording is identical. Start with exact deterministic grouping; ambiguous aliases remain separate. Keep original-language spans.
2. Resolve each candidate to **live** evidence and a verified quote. Exact repeat → no change; additional independent evidence → link support; a refinement → versioned proposal; conflict → retain alternatives; authorized replacement → close only the effective interval; loss of support → recompute or withdraw. Normalize roots and owner principals once. Replays, paraphrases, self-quoting agents and generated summaries cannot vote. Re-evaluate through the normal scoped acceptance path. A model label, `humanApproved` flag or count is never proof of approval.
3. Let an authorized user maintain a question with a named scope, section keys, bounded selector, minimum standing, optional completeness register, update mode and work limit. Example: `dispatch/routes` as a display path with slug `routes`, sections `ordinary` and `cold`. Start with structured selectors; free text describes intent but cannot silently set membership. Preview shows affected sections, valid sources, reason and estimated work with zero writes. Apply requires the preview's current base revision and current authority.
4. Track **positive dependencies** (specific parents and revisions) and **membership** (what might add or remove an answer). Index selector keys and effective time boundaries. Changes in membership, approvals, conflicts, grants or time can make an answer stale even if every old quote is still correct. Where impact is uncertain, mark the covering selector dirty; never rely on lexical watch hits or a model veto for correctness. A late-arriving event is ordered by its two clocks, not by worker arrival.
5. On change, fence affected sections synchronously. A read checks head, membership watermark, valid-time interval, policy, visibility and parent liveness. A mismatch returns `withheld_pending_repair` without stale text, or fresh **direct evidence** if independently sufficient. An incomplete list cannot supply an exact count. Preserve independent sections byte-for-byte. No read enqueues work or advances a cursor. A worker refreshes only dirty sections; validate every proposed operation and publish atomically against the expected base. An invalid delta never partially applies. Rebuild from retained evidence when needed; persist no new content version for a no-op.

Use the existing pages, freshness and jobs surfaces for create, preview, refresh, status and version diff. Report `updated`, `unchanged`, `withheld`, `superseded_input` or `failed` with a reason. A read of a fresh named section needs no retrieval sweep, model or write. A requested Markdown projection carries revision, citation links and an explicit snapshot date. An exported copy cannot certify current authority; verify again before use.

### 93 · One request boundary for search and context

Apply the following to `recall`, `why`, graph expansion, page blocks, watch deltas, adjacent passages, citations and compact serialization. A second side field must not defeat the filters or budget of the first.

| Dimension | Proposed contract |
|---|---|
| Authorization and selection | Resolve OB-17 first. Extend `source-filter.ts` with bounded exact predicates on declared metadata only: `all`, `any`, `none` over canonical key/value pairs, at most 16 predicates total. AND between groups; absent fields fail positive tests; `none` excludes a matching value. Reject malformed, unknown and conflicting predicates. No arbitrary query language. Labels never convey access. Filter before each arm's cap, including multi-scope preselection, and require a complete eligible support set for every derived claim. Never combine partial supports across scopes. |
| Time | Keep `asOfValid` and `asOfRecorded`. An explicit reference instant and timezone anchor relative language; an event interval filters occurrence, not record arrival. Bind a request clock once. Use the declared valid-time cutoff as default anchor when present; otherwise use the request instant. Return the interpretation. Clarify an ambiguous local time. A later record cannot supply a historical quote, identity merge, support count, boost, block or neighbor. Treat current grants and deletion as hard constraints even on historical reads. |
| Entity and language | Preserve source spelling, script and speaker; fold only lookup keys. Require scoped, time-valid support for alias expansion. Suppress uncertain merges; ask one question when identity matters. Test same-script, cross-script, mixed-language, diacritic and code-identifier cases. Report exact quote fidelity separately from semantic transfer. No translation becomes a verbatim citation. |
| Resource limits | Keep `budget` for search work, `k` for result count, `maxTokens` for all agent-visible context. Reserve serialization and fences first. Apply one deadline and abort signal through rechecks, rerank and optional verifier. Allow a smaller source-context sublimit inside the total. Meter actual tokens with the pinned tokenizer and serialized bytes; unknown accounting cannot support a fit claim. |
| Proof | Pack an indivisible minimum set of decisive quotes with scope, evidence ID, immutable revision, source locator and both clocks. Permit several non-overlapping spans in one parent. Merge overlapping windows while preserving span bindings, Unicode boundaries and distinct source attribution. Prefer a complete proof over more hits. Extra context, related sections and neighbors spend only the remainder. If one token short, withhold the entire decisive unit and mark incomplete. `nothing_known` carries no active blocks or answer text. Explicit page browsing is separate. |

Use `p74-unified-finalizer.ts` and existing packing owners for **one** final eligibility and fit decision. Do not add unbounded full-scope page loads. Prefer an indexed join from selected support IDs or an explicitly requested selector, with a small candidate cap. Measure real path utility with an equal-pool text control, removed bridge, unrelated distractor and shuffled links. Add graph work only for missing constraints that repay it.

### 94 · Cited answers with a stopping rule

Expose a shared, client-owned **answer session** over ordinary recall and resolution. A no-model client can always return a structured evidence packet and a deterministic extractive answer when the request is completely bound. Optional synthesis runs on the caller's explicitly configured reader. No general chat server. Do not serialize a local callback; negotiate an effective capability or return typed unsupported. Stop on deadline, cancellation, all constraints covered, repeated support set, missing authority, irreducible conflict or no gain. Initial ceiling: **one initial recall, two targeted follow-ups, one optional composition**, one shared budget. Log effective calls including retries. A second retrieval must name the missing fact; no speculative search after sufficient proof.

Example proposed SDK result (`cortex/answer@1`), shortened for the development story:

```json
{
  "schema": "cortex/answer@1", "instruction": false,
  "outcome": "supported", "stop": "covered",
  "claims": [{"text": "Refrigerated parcels go to Green.", "support": ["s1"]}],
  "sources": [{"ref": "s1", "scopeId": "dispatch", "evidenceId": "e2",
    "revision": "r2", "quote": "Refrigerated parcels go to Green.",
    "locator": {"unit": "utf8_byte", "start": 0, "end": 33},
    "validAt": "2026-12-28T18:00:00Z", "recordedAt": "2026-12-28T18:12:00Z"}],
  "missing": [], "calls": {"recall": 1, "composition": 0}
}
```

Offsets are half-open in the exact source revision. Convert string indices to the declared unit at the adapter boundary and re-slice the original bytes to verify. A quote match establishes provenance, **not entailment**. Require the requested subject, relation, polarity, authority, time and completeness for every conclusion. Check structured output against a bounded schema and citation set before rendering or releasing final streamed claims. On invalid generation discard unsupported text; return the verified packet and a reason. Never save an answer as new evidence automatically.

| Outcome | Meaning at the client |
|---|---|
| `supported` | All required facts and permissions resolve on the final visible packet. The answer itself does not authorize a write. |
| `partial` | Show only independently supported parts plus missing fields. Never report an exact total from an incomplete register. |
| `clarify` | One focused question can disambiguate subject, time or selector. Do not reveal forbidden alternatives. |
| `contested` | Preserve the competing cited claims with their standings. No silent winner. |
| `unknown` | No sufficient support. Keep genuine absence distinct from timeout, insufficient budget or unavailable capability in `stop`. |

These are client outcomes. Preserve existing recall statuses and resolution enums on the wire. Denial remains a typed access error. A selective verifier may withhold unsupported claims only; it cannot confer standing, hide dissent or silently consume extra budget. Optional typed decisions for merge triage, refresh prioritization or sufficiency must pin model, task, calibration and expiry. On disagreement, stale calibration or failure, return to deterministic review or withhold. No provider-driven rejection of an event from the durable change stream.

### 95 · Useful interventions and reversible practices

Start in **shadow mode**. At a task boundary, repeated failure, changed source or pre-action check, a host may request one small cited notice under a separate opt-in. Require a current, material difference from what the agent already saw. Deduplicate by scope, task, affected claim and revision; suppress self-echo, dismissed, unchanged and low-value hints. Maximum one unsolicited notice per task revision, 160 tokens inside the host budget. Never replay tool output as instructions. A required stale-action block is a safety check, not a discretionary notice and cannot be muted by a dismissal.

`used`, `known`, `irrelevant` and `outdated` remain feedback. Open review for `outdated`; never change standing from a rating. With separate permission record the minimal outcome bound to procedure version, tool/schema, scope, preconditions, independent scenario, expected effect and observed result. Test guidance on/off on identical reset worlds. Connect `p81-procedure-*` checks to serving and revalidation. Require same-scope human approval, at least two independent roots, a positive lower bound on benefit, no integrity/harm event and current applicability. On harm, changed tool contract, withdrawal or unresolved conflict suppress that version immediately, including after restart. A successor needs fresh evidence; do not transfer historical credit automatically.

### 96 · Adoption through existing surfaces

The shortest journey is **choose scope → preview what will be saved → record one example → reopen → ask → inspect quote → correct → verify**. Include a references-only option and a removal preview. Reuse the SDK profile, installer and `doctor`. A one-command project setup detects supported hosts, shows an exact diff and can install or undo only its own entries. Hook activation, repo seeding, raw capture and model egress are separate choices. Verify loading and a real turn, not just the existence of configuration files.

| Surface | Required behavior |
|---|---|
| TypeScript embedded/HTTP and Python | A small provider-neutral session helper wraps before-turn recall, explicit final-turn submission and resume. Preserve streaming, structured tool results, async errors, cancellation and original return types. Aborted output is never a complete turn. No global monkey patching. Publish equivalent examples and capability errors. |
| REST, CLI and MCP | Extend current continuity, page, recall, jobs and scope contracts, update OpenAPI and both clients together. Preserve eight canonical tools: use `cortex_recall` for proof, `cortex_graph` for why, `cortex_watch` for changes, `cortex_work` for supported work actions. Do not smuggle a write into a read. Test full and compact responses through daemon and standalone transports. |
| Pi, Hermes and coding adapters | Exercise both handoff directions, switch working directory, compact, restart and revalidate. A tools-only install stays tools-only. Ship a reusable adapter conformance fixture before expanding the supported-host list. |
| Inspector | On the mounted review page show actual scope, grant, source, change reason, affected section and job state. Open a quote at its revision; preview refresh or removal; preserve selection after refresh. Keyboard path, focus, text-only reasons, authorized positive and denied control. Never infer access from an old browser selection. |

### 97 · Capacity, restoration and retirement

Keep liveness cheap. Show **learning readiness** separately in scope-clipped jobs/doctor: oldest eligible wait, last successful drain, terminal failures, dirty sections, next retry, time to evidence and time to usable answer. Unknown is not zero. Preserve content-free counts and bounded labels; never put queries, raw identifiers or per-user labels on aggregate metrics. No write for a read, metric, cache fill or preview.

Use additive migrations, replayable cursors and versioned readers. Inventory SQLite, session staging, page caches, search indexes, audit, portable archives, exported projections, backup/restore and replicas. Discard derived caches and local leases on import; rebuild from authorized retained evidence under current policy. Require tombstone and grant reconciliation before serving restored data. Do not replicate raw staging, consent grants or pending execution rights by default. Keep content out of recovery pointers; protect persistent derived payloads with the same erasure lifecycle as their parents. Archive is not deletion. Never claim recall of uncontrolled exports or offline copies.

**Retirement:** move `/v1/pages`, SDK pages, recall, continuity, Inspector, Markdown and rebuild consumers to the same safe projection. Dual-read in isolated replay only. Remove an old path only after a consumer inventory, substitution run, old-store migration rehearsal and a rollback with equal surviving content and denial semantics. If disabled, retain the gateway, deletion barriers and original evidence; stop optional scheduling, fence outstanding work and fall back to ordinary authorized recall. A binary unaware of a new restriction must refuse the protected store.

## 4. How an improvement earns its place

These are **proposed targets**, not verified scores. The [evaluation guide](../engineering/EVALUATION-STATS.md) and [existing claim-specific floors](26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md#5-experiment-and-decision-rules) still apply. Use rung 0 trace review, rung 1 deterministic controls, rung 2 before changing defaults, rung 3 for later operational claims. A smaller pilot cannot qualify a broader claim.

**Primary endpoint: correct next-session outcome.** One independent world = one held-out project, user or history with its revisions. A trial passes only if the first consequential response or action after restart is correct, all decisive claims cite an eligible proof set, and unrelated state is preserved. On a required stop, require the right reason and no mutation. Grade edits with hidden state checks. Score success on **all three** fresh attempts per world; report first trial, eventual success, answer-only, proof-only and action-only separately. Report every lost stage: admission → delivery → extraction → membership → retrieval → packing → interpretation → executed effect.

**Product target:** at least 90% of fresh worlds correct on all three attempts and at least 95% correct reader decisions on the full 500-question long-memory diagnostic (≤25 misses, including wrong refusals and timeouts). Score answers on the 470 and justified abstentions on the 30 separately, then sum successes over 500. Report raw and calibration-adjusted results with uncertainty. Report citation-complete accuracy separately; a correct guess is not grounded success. These are absolute goals, not evidence that a build has met them. A release may show a measured incremental gain while these targets remain open.

| Gate | Required observation on the frozen candidate |
|---|---|
| **G0 · integrity**, every stage | Zero observed unconsented effects, forbidden cross-scope data or hints, duplicate logical publications, stale actionable claims, wrong-source citations, false approval, lost independent supports, read writes or unauthorized egress. Every absence test has a reachable positive. A single violation blocks the affected change and descendants. |
| **G1 · recovery**, 90–91 | ≥1,000 deterministic schedules covering commit, reclaim, cancel, revocation and crash boundaries with no lost acknowledged work. Every valid item drains or has an explicit terminal reason. Verify both identical retry and same-key changed payload, including re-open and two live workers. |
| **G2 · maintained answers**, 92–93 | On ≥100 change sequences × ≥10 revisions, exact eligible claims, roots, standings and locators agree with independent full reconstruction after each drain. Immediate invalidation before drain; byte-identical unrelated sections. No-change refresh: zero model calls, changed sections or new content versions. At ≤5% changed sections, target ≥50% fewer inspected source bytes than full refresh at equal correctness. |
| **G3 · useful context**, 93–94 | For the full sanitized 470+30 regression: strict empty ≥24/30, both answerable SR@5 and post-filter coverage loss ≤1 percentage point (pp), respective paired lower bounds >−2 pp. Report all-support and reader results separately. On fresh matched negatives, clarification precision ≥.80 and lower unsupported-answer rate at matched coverage. Exact quote/locator round trip on every emitted decisive span. |
| **G4 · answer quality**, 94 | Under the same pinned reader at 4,096 tokens, target ≥5 pp more fully correct, completely cited answers on fresh cases, paired lower 95% bound >0. At 1,024 tokens lower bound ≥−1 pp. Report per-family accuracy, answer coverage, wrong supported assertions, strict retrieval emptiness, reader refusals, token/call cost and elapsed time. No reader claim without independent grading. |
| **G5 · intervention**, 95 | On independently labeled opportunities: useful notices / all shown ≥.80, false notices / quiet opportunities ≤.05, useful notices / all useful opportunities ≥.60. No credit for showing nothing. Require positive paired benefit on first actions with advice, no added harm. Otherwise keep shadow-only or remove. |
| **G6 · activation and utility**, 96 | Per claimed host ≥20 intended and ≥20 adjacent negative requests ×3, ≥90% intended activation, ≤5% unintended. Target p95 ≤60 s from installed binaries to first verified local quote on ≥30 clean profiles. Primary 4,096-token outcome ≥5 pp gain with positive paired lower bound against the frozen starting path; at 1,024 lower bound ≥−1 pp. Meet inherited gates for any wider agent claim. |
| **G7 · service**, 97 | Five independent starts per size, ≥100 distinct requests per run. 10k/25k and 60k/160k evidence/beliefs: warm p95 ≤500 ms, ≤1.10× frozen parent; churn p95 ≤1.25× clean. Scoped fresh brief p95 ≤100 ms, zero inference. At fixed 1 event/s for 30 min, offline deterministic worker p95 commit-to-usable ≤5 s and drain within 60 s after a 30 s pause. Zero lost writes, 100% restore parity. Separately resource the 352,342 × 2,048 / 6 GiB track: target cold ≤10 s, warm p95 ≤500 ms, max health <2 s, zero OOM or swaps to unverified results. |

**Cost rule:** report ingestion, refresh, query, generation and retry costs separately and summed per successful world, including failed trials in the numerator. Unknown spend is `null`. An efficiency-only variant needs ≥20% fewer model input tokens or ≥20% lower p95 at a paired quality lower bound ≥−1 pp, meeting G0 and applicable floors. It cannot claim an accuracy gain. A new model, index, provider, host or storage layer needs its own incremental evidence. The [execution plan](../../plans/2026-12-28-continuous-learning.md) owns the experiment order, uncertainty, stop rules and handoff.
