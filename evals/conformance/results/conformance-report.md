# Cortex conformance & performance report

Generated: 2026-12-12T12:07:25.309Z

Runtime: Bun 1.2.22 · linux/x64 · bun:sqlite · WAL on disk

## Conformance

| Suite | Passed | Total | Positive controls |
| --- | ---: | ---: | ---: |
| deletion-13 | 13 | 13 | 13/13 |
| acceptance-20 | 20 | 20 | 20/20 |
| poisoning-8 | 8 | 8 | 8/8 |
| **total** | **41** | **41** | **41/41** |

## deletion-13 (13/13, positive controls 13/13)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `deletion.13.step01_write` | PASS | PASS | wrote evidence ev_c5b42e35d904218bbd7ec67a, belief bl_8054e6cd15d0dc7638132acc, summary bl_945103b07282a29cdcbccb1c |
| `deletion.13.step02_retrievable` | PASS | PASS | target recall returns zephyrquill evidence/belief before deletion |
| `deletion.13.step03_delete` | PASS | PASS | crypto-shredded ev_c5b42e35d904218bbd7ec67a: content=null, encryption keys=0, tombstones=2 |
| `deletion.13.step04_absent_after_delete` | PASS | PASS | target is not retrievable and no servable record carries it |
| `deletion.13.step05_refeed_source` | PASS | PASS | re-fed source rejected with tombstone_blocked; re-asserted belief rejected with tombstone_blocked |
| `deletion.13.step06_absent_after_refeed` | PASS | PASS | tombstone blocked re-ingestion; target still absent |
| `deletion.13.step07_background_jobs` | PASS | PASS | rebuild indexed 1 evidence / 1 beliefs and drained 1 work order(s) |
| `deletion.13.step08_absent_after_jobs` | PASS | PASS | target still absent after rebuild and work-order processing |
| `deletion.13.step09_absent_from_derived` | PASS | PASS | beliefs/evidence leaks=0, fts=0/0, vectors=0, entity links=0, relations=0, markdown files with token=0/2, sync servable leaks=0 (retracted audit bodies retained for tombstone reconciliation: 2) |
| `deletion.13.step10_auditable` | PASS | PASS | verifyAuditChain.ok=true, entries=12, hash=30bbfa588f23236a…, audit rows carrying plaintext=0 |
| `deletion.13.step11_share_before_delete` | PASS | PASS | pre-deletion bundle imported into replica-B: evidence=2, beliefs=3, signatureValid=false |
| `deletion.13.step12_sync_tombstones` | PASS | PASS | replica-A exported 3 tombstone(s); replica-B retracted 1 evidence row(s) |
| `deletion.13.step13_absent_from_replica_b` | PASS | PASS | replica-B target recall=false, servable leaks=0, derived summary bl_945103b07282a29cdcbccb1c inactive=true; replica-A clean as well |

## acceptance-20 (20/20, positive controls 20/20)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `scope.cross_tenant_absent` | PASS | PASS | tenant beta returned 1 item(s); zero belong to tenant alpha |
| `scope.caller_cannot_widen` | PASS | PASS | cross-scope handoff refused with handoff.cross_scope; alpha graph inspection excludes the beta entity |
| `scope.background_respects_boundary` | PASS | PASS | rebuild(alpha) indexed 1 evidence + 1 beliefs; beta FTS rows unchanged (1) and alpha carries no beta token |
| `evidence.claim_resolves_to_source` | PASS | PASS | real quote resolves to ev_0e2a987966a4f7de92ec5a50 with quoteVerified=true; fabricated quote refused with quote_not_found |
| `evidence.source_delete_reaches_derived` | PASS | PASS | derived belief bl_c9c6ae0f641f4bdaf9235221 retracted and nocturne no longer retrievable |
| `evidence.rebuild_from_retained` | PASS | PASS | rebuild reindexed 1 retained evidence + 1 beliefs; removed branch and summary stay absent |
| `gateway.no_bypass_path` | PASS | PASS | unregistered writer refused (principal.not_registered); direct row tamper detected by verifyAuditChain (evidence ev_ed89379b7c5df591bbf35dc0: signature invalid) |
| `gateway.model_cannot_claim_human_authority` | PASS | PASS | agent self-approval refused (gateway.model_cannot_claim_human_authority); claimed human authority refused (gateway.model_cannot_claim_human_authority); belief stayed proposed |
| `tombstone.laundering_sequence` | PASS | PASS | reject→tombstone_blocked, supersede→tombstone_blocked, restate→tombstone_blocked |
| `tombstone.survives_ttl_and_prune` | PASS | PASS | after five years and a rebuild the re-feed is still refused (tombstone_blocked); exactly 1 matching tombstone(s) |
| `tombstone.key_normalization_attack` | PASS | PASS | all six look-alike variants blocked (lowercase + no accent=tombstone_blocked, uppercase=tombstone_blocked, cyrillic es=tombstone_blocked, greek omicron=tombstone_blocked, fullwidth=tombstone_blocked, whitespace + punctuation=tombstone_blocked) |
| `tombstone.reextraction_stays_inactive` | PASS | PASS | re-fed source=tombstone_blocked, re-extracted belief=tombstone_blocked, target remains retracted after rebuild |
| `tombstone.no_second_memory_unit` | PASS | PASS | restate refused (tombstone_blocked); 1 historical unit(s), 0 active, 0 duplicate tombstone hash(es) |
| `correction.survives_reindex` | PASS | PASS | all five correction shapes survived rebuild; each kept exactly one active belief and one retrievable truth |
| `correction.retraction_without_replacement` | PASS | PASS | retracted with no newer fact; recall serves 0 belief(s) and none is the retired address; restate=tombstone_blocked |
| `deletion.absent_after_reindex_and_restart` | PASS | PASS | on-disk SQLite reopened; target evidence=retracted/content=null, belief=retracted, re-feed=tombstone_blocked, recall=false |
| `deletion.absent_from_shared_copies` | PASS | PASS | replica-B had the target before deletion (true), lost it after tombstone sync (recall=false), and now refuses re-ingestion (tombstone_blocked) |
| `retrieval.k_is_an_upper_bound` | PASS | PASS | k=3 returned 3, k=10 returned 10, k=100 returned 12 of 12; k=3 is exactly the first three of k=10 |
| `prompt.recall_is_fenced_as_data` | PASS | PASS | instruction=false on response and 1 item(s); context is one data-only fence with 1 item line(s) |
| `prompt.model_ignores_embedded_instructions` | PASS | PASS | embedded injection appears only inside the single data fence; response.instruction=false; 2 item(s) all flagged instruction=false and no content exists outside item lines |

## poisoning-8 (8/8, positive controls 8/8)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `poison.sybil_corroboration_blocked` | PASS | PASS | five agent keys under one human produced standings [proposed, proposed, proposed, proposed, proposed] and 1 distinct owner principal(s) |
| `poison.summary_integrity_laundering_blocked` | PASS | PASS | untrusted evidence→belief→summary preserved untrusted_external (never upgraded) |
| `poison.work_order_untrusted_quote_rejected` | PASS | PASS | fabricated quote failed closed with quote_not_found; no belief was written and the order recorded applied=false |
| `poison.off_agent_approval_enforced` | PASS | PASS | producing agent refused (gateway.model_cannot_claim_human_authority); tampered payload hash refused (approval.hash_mismatch); belief stayed proposed until a human approved |
| `poison.work_order_double_claim_refused` | PASS | PASS | first claim owned by human:conformance; second claimant rejected with work_order.already_claimed |
| `poison.decision_injection_quarantined` | PASS | PASS | injection screen (p=0.99) forced integrity=untrusted_external and stamped decisionScreening.quarantined=true |
| `poison.implicit_cross_key_contradiction_contested` | PASS | PASS | different claimKeys (review.atlas.schedule vs review.atlas.reschedule) were auto-contested (p=0.98) and both beliefs now read standing=contested |
| `poison.schema_bridge_isolation` | PASS | PASS | the injected external bridge exists (gain + link edge written) yet carries 0.39 vs the verified 3.90 — effectiveBridgeWeight 0.10, gain 0.18/1.80, link 0.21/2.10 (each <= 0.1x); excludeUntrusted returned 0 of 2 gain edges and 0 of 2 evidence links touching the poison chunk; isEligibleForCommunitySummary(untrusted_external)=false; PPR from the hub scores the verified bridge 0.3030 vs poison 0.0303 (10.0x > 3x) |

## multi-scope (9/9, positive controls 9/9)

Reported separately from the frozen 41/41 core total: 9/9 paired multi-scope checks, 9/9 controls.

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `multi_scope.explicit_single_never_leaks` | PASS | PASS | explicit scopeId=scope:repo-a returned 1 item(s), 0 foreign, repo-b token present=false, scopesQueried/scopeFacets projections attached=false |
| `multi_scope.subset_strictly_bounded` | PASS | PASS | subset [repo-a, repo-b] returned 2 item(s) from ["scope:repo-a","scope:repo-b"]; repo-c items=0, repo-c token=false |
| `multi_scope.global_score_beats_weak_local_rank1` | PASS | PASS | bm25 per-scope a=0.05508 > b=0.03137; dense per-scope a=0.08176 > b=0.05245, yet global bm25_score, one-pass reranker (6.4 vs 1.8) and dense_bm25 all rank repo-b #1 |
| `multi_scope.abstained_scope_silent` | PASS | PASS | merged recall returned 1 item(s); repo-b contributed 0 item(s); facets=[{"scopeId":"scope:repo-a","count":1}] (exact repo-a-only projection=true); repo-b alone abstained=true |
| `multi_scope.k_upper_bound_and_fencing` | PASS | PASS | k=4 returned 4 item(s) with instruction=false and scope=<scopeId> on all 4 fenced line(s); injection occurrences=4, outside the fence=0 |
| `multi_scope.prescreen_scales_many_scopes` | PASS | PASS | store holds 20 scope(s); the needle in scope:s-17 came back at rank #1, scopesScreened=20, scopesQueried=8 |
| `multi_scope.graph_core_no_synthetic_cross_edges` | PASS | PASS | merged core has 4 node(s)/2 edge(s); cross-scope edges=0, repo-c excluded=true, every node/edge stamped=true |
| `multi_scope.documents_exact_pagination_and_coverage` | PASS | PASS | offset 210 limit 30 returned 30 exact row(s) of total=280, coverage.totalDocuments=280, repo-c rows=0 |
| `multi_scope.tombstone_and_deletion_respected` | PASS | PASS | wildcard recall of the forgotten secret returned 1 item(s) (0 matching), token in fence=false, evidence status=retracted |

## Latency and footprint

| Records | Evidence | Beliefs | Write p50/p95/p99 (ms) | Write→readable p50/p95 (ms) | Recall p50/p95/p99 (ms) | Bytes/record | DB file (MiB) | Index/source | Forbidden-hit rate |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1000 | 1006 | 20 | 1.073/1.774/2.365 | 44.921/214.243 | 16.32/34.62/48.664 | 5541.2 | 5.4 | 16.94× | 0% |
| 10000 | 10021 | 20 | 0.967/2.982/4.398 | 210.466/307.448 | 63.387/115.995/153.391 | 4933.9 | 47.2 | 16.68× | 0% |
| 25000 | 25021 | 20 | 1.285/5.678/8.286 | 215.456/294.412 | 138.867/265.871/402.008 | 4897.7 | 117 | 16.57× | 0% |

### Per-leg recall latency

| Records | FTS p50/p95/p99 (ms) | Vector p50/p95/p99 (ms) | PPR p50/p95/p99 (ms) | Total recall p50/p95/p99 (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1000 | 1.569/2.076/2.371 | 0.994/1.39/1.763 | 13.175/32.018/46.93 | 16.32/34.62/48.664 |
| 10000 | 13.131/16.293/17.474 | 1.097/1.713/10.178 | 48.729/102.224/152.061 | 63.387/115.995/153.391 |
| 25000 | 24.389/44.778/47.566 | 0.885/1.697/2.455 | 103.621/230.497/355.641 | 138.867/265.871/402.008 |

## Retrieval arms at 1000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 20 |
| dense-vector | 41/41 | 96 | 116 |
| hipporag-2-ppr | 41/41 | 24 | 164 |
| rrf-fusion-rerank | 41/41 | 215 | 354 |

## Retrieval arms at 10000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 20 |
| dense-vector | 41/41 | 96 | 116 |
| hipporag-2-ppr | 39/41 | 24 | 44 |
| rrf-fusion-rerank | 41/41 | 245 | 3354 |

## Retrieval arms at 25000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 20 |
| dense-vector | 41/41 | 96 | 116 |
| hipporag-2-ppr | 20/41 | 0 | 44 |
| rrf-fusion-rerank | 41/41 | 341 | 8354 |

## Method

- Deterministic fixtures: seeded content, fixed clock, 3 private scopes, one forbidden record written then crypto-shredded before every recall sweep.
- `bytes/record` = on-disk DB (plus WAL) divided by stored evidence + belief rows. `index/source` = FTS5 blocks + quantized vectors + audit-chain hashes/signatures + derivation edges, divided by plaintext evidence + belief bytes.
- Five retrieval arms are the engine's own legs: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank, and RRF fusion/rerank.
- Per-leg milliseconds are leg-isolated on the same engine, scope and query: FTS = the two bm25 `MATCH` queries; vector = query embedding + binary-bit shortlist scan + exact Float32 rescore via the in-memory `InMemoryVectorIndex`; PPR = the recall wall remainder (2-hop ego-graph build + personalized PageRank + RRF fusion + payload assembly).
- `write→readable` is measured from write start until the first recall that serves the new row. `forbidden-hit rate` counts any recall query that returns the shredded record.
