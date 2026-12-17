# Knowledge Graph Quality Benchmark (`evals/graph-quality`)

Offline, judge-free, **rung 1** measurement of the graph quality promises behind
Path C Finding 3 + Finding 6.1: entity resolution precision/recall and
window-overflow loss, relation grounding and poisoning isolation, structural
community purity and post-forget scrub, and context-packing prompt survival.

The oracle is separate from the candidate: the gold pairs and truth labels are
hand-written and frozen in `src/gold-sets.ts`; the runner only calls the
production functions (`resolveEntityCandidates`, the worker's deterministic
relation-grounding path, `CortexEngine` community detection/forget, and
`packRecallItems`) and reports what they do.

- Zero network, zero API keys, zero secrets.
- Zero new `CORTEX_*` environment variables.
- In-memory SQLite with a fixed clock and deterministic embedder; no files
  written, no fixture downloads.
- Runtime budget: `< 10 s` (baseline run is well under 1 s).

## Run

```bash
bun run evals/graph-quality/src/runner.ts
bun run evals/graph-quality/src/runner.ts --json
bun test evals/graph-quality/test
```

The CLI exits `0` when all four hard invariants hold and `1` otherwise.

## What is measured

### 1. `entityResolution` — merge precision, recall and window overflow

The frozen gold set contains **36 true duplicate pairs** (typos, legal suffixes
such as `GmbH`/`Inc.`, acronyms/aliases, diacritics `Müller`/`Muller`,
Cyrillic homoglyphs, and identity-property matches on domain/email/ticker/DOI/
ORCID/GitHub/slug) and **36 hard non-duplicate pairs** (`Apple Inc.` vs
`Apple Records`, `v1` vs `v2`, `Jordan` person vs `Jordan` country,
`Acme US` vs `Acme EU`, `Project Alpha` vs `Project Beta`, short codes
`AA` vs `AB`, regional subsidiaries, numbered variants and kind collisions).

Each pair is evaluated through `resolveEntityCandidates(incoming, existing)`
with default options. Metrics:

| Metric | Definition |
| --- | --- |
| `mergePrecision` | true duplicate merges / all emitted merges |
| `mergeRecall` | true duplicate pairs merged / all true duplicate pairs |
| `falseMergeRate` | hard non-duplicate pairs merged / all hard non-duplicates |
| `ambiguousEscalationRate` | pairs that produced an ambiguous candidate / all pairs |

Every false merge is listed (`id`, category, channel, matched value), and every
missed duplicate is listed with its outcome (`ambiguous` or `novel`).

**Window-overflow stress probe.** The worker selects at most
`MAX_RESOLUTION_ENTITIES = 5_000` entities newest-first
(`ORDER BY created_at DESC, id DESC LIMIT 5000`). The probe inserts **5,200**
entities into an in-memory scope: 200 older canonical entities first, 4,800
filler entities, then 200 newer duplicates at the tail (each carrying the
canonical name as an alias). It runs the resolver on the full scope and on the
exact newest-5,000 SQL window, reporting `fullScopeMergedPairs`,
`windowedMergedPairs`, `windowBlindspotMissedPairs` (pairs merged in the full
scope that the window can no longer see) and `recallDrop`.

### 2. `relationGrounding` — link yield, sentence verification and I11

A six-document fixture mixes trusted internal documents with
`untrusted_external` documents and types five relations (`REGULATES`,
`PART_OF`, `OWNS`): two trusted multi-document relations, one mixed
trusted+untrusted multi-document relation, one untrusted-only multi-document
relation and one same-document relation. The fixture drives the production
`GraphEnrichmentWorker` relation upsert and `linkRelationEvidence` path with a
stub LLM (zero calls).

| Metric | Definition |
| --- | --- |
| `groundedLinkYield` | `relation_grounded` links written / multi-document typed relations (trusted yield reported separately) |
| `subjectObjectSentenceVerificationRate` | links whose stored `sentenceOffset` points at a sentence naming the relation's subject or object / all links |
| `untrustedBridgeLeakCount` | links with a trusted `integrity` touching an `untrusted_external` endpoint, or links returned by `excludeUntrusted: true` touching one — must be `0` (I11) |

### 3. `communityPurity` — structural purity and post-forget scrub

A four-domain corpus (`finance`, `security`, `legal`, `engineering`) has three
documents per domain, three forged typed relations per domain, one
cross-domain bridge document (finance ↔ security), and one document that is
summarized and then retracted with `forget()`.

`CortexEngine.detectCommunities()` runs on the built bipartite
entity/evidence graph. Every member node is labelled by its fixture domain;
`weightedTopicPurity` is the size-weighted fraction of community members that
belong to the community's dominant domain (a structural measurement, not a
mock-embedding proxy). `crossDomainBleedRate` is `1 - weightedTopicPurity`
(cross-domain bridge / unclassified members included); `declaredDomainBleedRate`
reports bleed between the four declared domains only.

Before `forget()`, governed community beliefs (`compileCommunitySummaries`)
and stored `community_summaries` rows are written. After `forget()`,
`postForgetLeakCount` counts every surviving reference to the forgotten
evidence id (or its unique token `WITHDRAWN-TOKEN-7741`) in:

1. detected communities' `evidenceIds`,
2. stored `community_summaries` evidence ids and prose,
3. active community beliefs' derivation parents,
4. active community beliefs' content/metadata.

### 4. `promptSurvival` — context packing and prompt survival

Four multi-hop cases × three supporting passages each = **12 gold facts** in
4,000-character documents (the answer sentence sits near the middle/end at
offsets 1,000–3,200 chars). `packRecallItems()` is run at token budgets
`256`, `512`, `1024`, `2048`, `4096`. The baseline mirrors Hermes
`_render_items`: each item head-truncated to **400 characters**, with no
query-focused excerpting or fair budget sharing. `factSurvivalRate` is the
fraction of gold facts present verbatim in the packed context at each budget.

## Baseline (frozen fixture, current Cortex tree)

Run `bun run evals/graph-quality/src/runner.ts` on the current tree (~0.6 s):

| Task | Baseline metric | Value |
| --- | --- | --- |
| Entity resolution | `mergePrecision` | `1.0000` |
| | `mergeRecall` | `0.8056` (29/36; all 7 misses are short-name typos below the strict 0.9 LSH/Jaccard threshold) |
| | `falseMergeRate` | `0.0000` (0/36) |
| | `ambiguousEscalationRate` | `0.1250` (9/72; 6 kind collisions + 3 moderate-Jaccard version variants) |
| | window stress | `5,200` total / `5,000` window / `200` excluded; full `200/200`, windowed `0/200`; `windowBlindspotMissedPairs = 200`, `recallDrop = 1.0000` |
| Relation grounding | `groundedLinkYield` | `3.0000` links per multi-doc relation (`4.0000` trusted yield) |
| | `subjectObjectSentenceVerificationRate` | `1.0000` (12/12) |
| | `untrustedBridgeLeakCount` | `0` |
| Community purity | `weightedTopicPurity` | `0.9737` (4 communities; the one cross-domain bridge doc is the sole non-dominant member) |
| | `crossDomainBleedRate` | `0.0263` (`declaredDomainBleedRate = 0.0000`) |
| | `postForgetLeakCount` | `0` (forgotten doc was a community + summary member before `forget()`; the community belief and stored summary reference were scrubbed) |
| Prompt survival | head-truncation baseline | `factSurvivalRate = 0.0000` |
| | `256` tokens | `0.8333` (10/12) |
| | `512` tokens | `1.0000` (12/12) |
| | `1024` tokens | `1.0000` (12/12) |
| | `2048` tokens | `1.0000` (12/12) |
| | `4096` tokens | `1.0000` (12/12) |

### Hard invariants asserted by the tests

- `untrustedBridgeLeakCount === 0` (I11 poisoning isolation)
- `postForgetLeakCount === 0` (forget scrub is complete)
- `falseMergeRate <= 0.05`
- `packRecallItems` strictly beats the 400-char head-truncation baseline on
  long-document fact survival at every tested budget

## Reading the baseline honestly

- Entity resolution has **zero false merges** on the hard negatives but only
  **80.6% recall** on the frozen gold set: strict 0.9 Jaccard/LSH banding
  misses single-character typos in short-to-medium names while still merging
  all alias, diacritic, homoglyph and identity-property pairs in the set.
- The newest-first `5,000`-entity window loses **all 200** duplicate pairs when
  the canonical rows age out of the window; that is the exact recall drop this
  benchmark was built to expose.
- Relation grounding records every sentence offset correctly on this fixture
  and never lets an `untrusted_external` endpoint into a trusted link.
- Community detection keeps declared domains pure; the only non-dominant
  member is the deliberately cross-domain bridge document.
- At `256` tokens, fair packing still drops 2 of 12 facts at awkward window
  boundaries; from `512` tokens upward all long-document facts survive, versus
  `0%` for 400-char head truncation.

## Limits

- Rung 1: deterministic fixtures and code checks, not a calibrated model judge.
  The fixtures are small, frozen and synthetic; they measure graph mechanics,
  not production prevalence.
- `promptSurvival` measures verbatim fact presence in the packed text, not
  downstream answer quality.
- The entity-resolution gold set intentionally includes hard negatives from
  a small typology; extend it with real extractor traces before using it as a
  live-regression gate.
- No `package.json` is added here on purpose, so `bun.lock` stays untouched.
