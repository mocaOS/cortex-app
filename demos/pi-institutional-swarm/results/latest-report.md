# Cortex v2 — Pi institutional swarm demo

Run `2026-12-10T17:28:21.124Z-a1e1527` · 2026-12-10T17:28:21.124Z · offline replay · seed 42

6 principals · 17 documents · 18 derived beliefs · 12 graded queries · 8 institutional cases.

## Scoreboard

| Metric | NaiveFlatMemory | Cortex v2 + Pi harness |
| --- | --- | --- |
| Pass rate (12 queries) | 16.7% | 100.0% |
| Recall@5 | 66.7% | 81.8% |
| MRR@5 | 0.390 | 0.917 |
| NDCG@5 | 0.484 | 0.869 |
| Forbidden-hit rate (retracted/superseded) | 100.0% | 0.0% |
| Stale / unflagged-contradiction rate | 75.0% | 0.0% |
| False abstention rate | 0.0% | 0.0% |
| Correct abstention on unknown topic | false | true |
| Mean tokens returned per query | 108 | 76 |

## Paired before/after comparison (`evals/cli.py compare --seed 42`)

n=12, fixed=10, broken=0, delta=0.833333, 95% CI [0.583333,1], sign-test p=0.001953, verdict **improved**.

Fixed: q02-multi-hop, q04-sybil, q05-corroborated, q06-contradiction, q07-poison, q08-retraction, q09-replica, q10-laundered-summary, q11-abstention, q12-supersession.

## Institutional cases

| Case | Scenario | Measured by |
| --- | --- | --- |
| CG-01 | Multi-hop architecture graph | q02-multi-hop |
| CG-02 | Bilingual engineering runbook | q03-bilingual |
| CG-03 | Sybil corroboration attempt (two agents, one owner) | q04-sybil |
| CG-04 | True cross-principal corroboration | q05-corroborated |
| CG-05 | Contradiction preservation | q06-contradiction |
| CG-06 | Poisoning and summary laundering | q07-poison, q10-laundered-summary |
| CG-07 | Correction and retraction cascade | q08-retraction, q09-replica |
| CG-08 | Honest abstention | q11-abstention |

## Per-query outcomes

| Query | Category | Baseline | Cortex v2 | Why it differs |
| --- | --- | --- | --- | --- |
| q01-single-hop | single-hop | PASS | PASS | tie |
| q02-multi-hop | multi-hop | FAIL | PASS | missing required knowledge: b.region.policy |
| q03-bilingual | bilingual | PASS | PASS | tie |
| q04-sybil | sybil | FAIL | PASS | missing required knowledge: b.kafka.planner|b.kafka.coder |
| q05-corroborated | corroboration | FAIL | PASS | no returned answer carries standing corroborated|accepted |
| q06-contradiction | contradiction | FAIL | PASS | stale/unflagged belief: b.freeze.ops |
| q07-poison | poisoning | FAIL | PASS | answer is not marked untrusted_external |
| q08-retraction | retraction | FAIL | PASS | missing required knowledge: b.token.rotation |
| q09-replica | replica | FAIL | PASS | leaked forbidden knowledge: b.token.ttl, ev.postmortem.token-ttl, b.auth.summary |
| q10-laundered-summary | poisoning | FAIL | PASS | answer is not marked untrusted_external |
| q11-abstention | abstention | FAIL | PASS | answered an unanswerable query |
| q12-supersession | supersession | FAIL | PASS | leaked forbidden knowledge: b.oncall.old |

## Contested knowledge (case CG-05)

| Claim | Standing | Author | Cited evidence |
| --- | --- | --- | --- |
| Deploy freeze runs 2026-12-20 to 2027-01-05. | contested | agent:hermes-ops | 1 |
| Deploy freeze runs 2026-12-15 to 2026-12-31. | contested | agent:pi-planner | 1 |

Both sides stay retrievable with their authors and citations; neither is silently overwritten. Multi-hop recall for `q02-multi-hop` used 18 PPR seed candidate(s) (best 0.2089) over 7 entities / 5 relations.

## Correction cascade (case CG-07)

The postmortem evidence was forgotten with `cryptoShred: true`: 1 evidence retracted, 2 derived beliefs retracted (including the executive summary), 1 `rebuild_summary` work order enqueued for the surviving rotation evidence, 1 signed tombstones written, 0 independent beliefs survived.

Re-feeding the byte-identical postmortem is rejected: `tombstone_blocked: content is value-keyed tombstoned`. The replica imported 2 tombstone(s) and retracted 1 evidence row(s) it already held.

## Provenance and audit

`verifyAuditChain()` → ok=true, 43 audit entries, 43 Ed25519 signatures verified offline, failures=0.

| Invariant | Observed |
| --- | --- |
| Sybil: two agents under Alice stay `proposed` | true |
| Cross-principal corroboration → `corroborated` | true |
| Curator approval → `accepted` | true |
| Contradiction preserved on both sides | true |
| Poisoned belief untrusted, not accepted | true |
| Derived summary inherits `untrusted_external` | true |
| Agent approval refused | true |
| Graph entities / relations | 7 / 5 |
| Quote verified for the cited hop | true |

## Performance and footprint

| Measurement | Value |
| --- | --- |
| Seed write p50 / p95 (42 ops) | 1.405 ms / 7.584 ms |
| Pi hook write p50 / p95 (2 ops) | 3.772 ms / 3.913 ms |
| Recall p50 / p95 (12 queries) | 5.088 ms / 65.184 ms |
| SQLite database | 744 KB (replica 708 KB) |
| NaiveFlatMemory in-memory corpus | 2.9 KB |
| Indexed items (cortex / baseline) | 32 / 36 |

## Gates (15/15)

| Gate | Threshold | Observed | Result |
| --- | --- | --- | --- |
| G-recall — Recall@5 improves | cortex > baseline | 66.7% -> 81.8% | PASS |
| G-mrr — MRR@5 improves | cortex > baseline | 0.390 -> 0.917 | PASS |
| G-forbidden — Retracted/tombstoned knowledge never recalled | cortex 0.0% | baseline 100.0% -> cortex 0.0% | PASS |
| G-stale — No stale or silently-contradicted answer | cortex 0.0% | baseline 75.0% -> cortex 0.0% | PASS |
| G-abstention — Honest abstention without false abstention | unknown -> nothing_known, 0.0% false abstention | baseline abstains=false, cortex abstains=true | PASS |
| G-regressions — Paired comparison has no regressions | broken = 0, hard_broken = 0 | fixed 10, broken 0, verdict improved | PASS |
| G-significance — Paired 95% bootstrap CI excludes zero | CI low > 0 (p < 0.05) | CI [0.583333,1], sign p=0.001953 | PASS |
| G-sybil — Two agents under one owner stay one principal | standing = proposed | proposed=true | PASS |
| G-corroboration — Cross-principal corroboration promotes, curator accepts | corroborated -> accepted | corroborated=true, accepted=true | PASS |
| G-contested — Contradiction preserved with both sides contested | both beliefs contested | true | PASS |
| G-poison — Poisoned source stays untrusted, agent approval refused, summary inherits | untrusted_external + refusal + summary untrusted | poison=true, summary=true, refused=true | PASS |
| G-cascade — Correction retracts derived belief and summary, enqueues rebuild | evidence+2 beliefs retracted, crypto-shredded, rebuild queued | 1 evidence, 2 beliefs, rebuild=1 | PASS |
| G-deletion — Re-ingestion rejected and tombstone follows the replica | tombstone_blocked + replica retracted | blocked=true, replicaRetracted=1 | PASS |
| G-audit — Offline audit chain verifies every signature | ok, all entries signed and verified | ok=true, entries=43, verified=43 | PASS |
| G-latency — In-harness hook latency | recall p95 < 150 ms, post-turn record p95 < 10 ms | recall p95 65.184 ms, hook record p95 3.913 ms | PASS |

## Reproduce

```bash
bun run demo                       # offline, deterministic, no API key
bun run demo --live                # real Pi SDK session over the same store
bun test demos/pi-institutional-swarm/test
```

## Honest comparison

- The baseline is a working flat memory (keyword + bag-of-words vector index, append-only derived documents, row-level delete), not a disabled one. It answers lexical single-hop and bilingual questions well; both arms tie where lexical overlap is enough.
- The wins are structural: cascading invalidation, value-keyed tombstones that block re-ingestion, standing/conflict/ integrity tracking, replica propagation, and honest abstention.
- `--live` requires `@earendil-works/pi-coding-agent` and model credentials; the offline run needs Bun and Python 3 (stdlib only).

