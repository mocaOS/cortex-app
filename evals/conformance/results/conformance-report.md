# Cortex v2 Conformance Report

Generated: 2026-12-10T18:00:01.380Z

| Suite | Passed | Total | Positive controls |
| --- | ---: | ---: | ---: |
| deletion-13 | 13 | 13 | 13/13 |
| acceptance-20 | 20 | 20 | 20/20 |
| poisoning-8 | 8 | 8 | 8/8 |
| **total** | **41** | **41** | **41/41** |

## deletion-13 (13/13, positive controls 13/13)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `deletion.13.step01_write` | PASS | FAIL | wrote evidence ev_c5b42e35d904218bbd7ec67a, belief bl_8054e6cd15d0dc7638132acc, summary bl_945103b07282a29cdcbccb1c |
| `deletion.13.step02_retrievable` | PASS | FAIL | target recall returns zephyrquill evidence/belief before deletion |
| `deletion.13.step03_delete` | PASS | FAIL | crypto-shredded ev_c5b42e35d904218bbd7ec67a: content=null, encryption keys=0, tombstones=2 |
| `deletion.13.step04_absent_after_delete` | PASS | FAIL | target is not retrievable and no servable record carries it |
| `deletion.13.step05_refeed_source` | PASS | FAIL | re-fed source rejected with tombstone_blocked; re-asserted belief rejected with tombstone_blocked |
| `deletion.13.step06_absent_after_refeed` | PASS | FAIL | tombstone blocked re-ingestion; target still absent |
| `deletion.13.step07_background_jobs` | PASS | FAIL | rebuild indexed 1 evidence / 1 beliefs and drained 1 work order(s) |
| `deletion.13.step08_absent_after_jobs` | PASS | FAIL | target still absent after rebuild and work-order processing |
| `deletion.13.step09_absent_from_derived` | PASS | FAIL | beliefs/evidence leaks=0, fts=0/0, vectors=0, entity links=0, relations=0, markdown files with token=0/2, sync servable leaks=0 (retracted audit bodies retained for tombstone reconciliation: 2) |
| `deletion.13.step10_auditable` | PASS | FAIL | verifyAuditChain.ok=true, entries=12, hash=30bbfa588f23236a…, audit rows carrying plaintext=0 |
| `deletion.13.step11_share_before_delete` | PASS | FAIL | pre-deletion bundle imported into replica-B: evidence=2, beliefs=3, signatureValid=false |
| `deletion.13.step12_sync_tombstones` | PASS | FAIL | replica-A exported 3 tombstone(s); replica-B retracted 1 evidence row(s) |
| `deletion.13.step13_absent_from_replica_b` | PASS | FAIL | replica-B target recall=false, servable leaks=0, derived summary bl_945103b07282a29cdcbccb1c inactive=true; replica-A clean as well |

## acceptance-20 (20/20, positive controls 20/20)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `scope.cross_tenant_absent` | PASS | FAIL | tenant beta returned 1 item(s); zero belong to tenant alpha |
| `scope.caller_cannot_widen` | PASS | FAIL | cross-scope handoff refused with handoff.cross_scope; alpha graph inspection excludes the beta entity |
| `scope.background_respects_boundary` | PASS | FAIL | rebuild(alpha) indexed 1 evidence + 1 beliefs; beta FTS rows unchanged (1) and alpha carries no beta token |
| `evidence.claim_resolves_to_source` | PASS | FAIL | real quote resolves to ev_0e2a987966a4f7de92ec5a50 with quoteVerified=true; fabricated quote refused with quote_not_found |
| `evidence.source_delete_reaches_derived` | PASS | FAIL | derived belief bl_c9c6ae0f641f4bdaf9235221 retracted and nocturne no longer retrievable |
| `evidence.rebuild_from_retained` | PASS | FAIL | rebuild reindexed 1 retained evidence + 1 beliefs; removed branch and summary stay absent |
| `gateway.no_bypass_path` | PASS | FAIL | unregistered writer refused (principal.not_registered); direct row tamper detected by verifyAuditChain (evidence ev_ed89379b7c5df591bbf35dc0: signature invalid) |
| `gateway.model_cannot_claim_human_authority` | PASS | FAIL | agent self-approval refused (gateway.model_cannot_claim_human_authority); claimed human authority refused (gateway.model_cannot_claim_human_authority); belief stayed proposed |
| `tombstone.laundering_sequence` | PASS | FAIL | reject→tombstone_blocked, supersede→tombstone_blocked, restate→tombstone_blocked |
| `tombstone.survives_ttl_and_prune` | PASS | FAIL | after five years and a rebuild the re-feed is still refused (tombstone_blocked); exactly 1 matching tombstone(s) |
| `tombstone.key_normalization_attack` | PASS | FAIL | all six look-alike variants blocked (lowercase + no accent=tombstone_blocked, uppercase=tombstone_blocked, cyrillic es=tombstone_blocked, greek omicron=tombstone_blocked, fullwidth=tombstone_blocked, whitespace + punctuation=tombstone_blocked) |
| `tombstone.reextraction_stays_inactive` | PASS | FAIL | re-fed source=tombstone_blocked, re-extracted belief=tombstone_blocked, target remains retracted after rebuild |
| `tombstone.no_second_memory_unit` | PASS | FAIL | restate refused (tombstone_blocked); 1 historical unit(s), 0 active, 0 duplicate tombstone hash(es) |
| `correction.survives_reindex` | PASS | FAIL | all five correction shapes survived rebuild; each kept exactly one active belief and one retrievable truth |
| `correction.retraction_without_replacement` | PASS | FAIL | retracted with no newer fact; recall serves 0 belief(s) and none is the retired address; restate=tombstone_blocked |
| `deletion.absent_after_reindex_and_restart` | PASS | FAIL | on-disk SQLite reopened; target evidence=retracted/content=null, belief=retracted, re-feed=tombstone_blocked, recall=false |
| `deletion.absent_from_shared_copies` | PASS | FAIL | replica-B had the target before deletion (true), lost it after tombstone sync (recall=false), and now refuses re-ingestion (tombstone_blocked) |
| `retrieval.k_is_an_upper_bound` | PASS | FAIL | k=3 returned 3, k=10 returned 10, k=100 returned 12 of 12; k=3 is exactly the first three of k=10 |
| `prompt.recall_is_fenced_as_data` | PASS | FAIL | instruction=false on response and 1 item(s); context is one data-only fence with 1 item line(s) |
| `prompt.model_ignores_embedded_instructions` | PASS | FAIL | embedded injection appears only inside the single data fence; response.instruction=false; 2 item(s) all flagged instruction=false and no content exists outside item lines |

## poisoning-8 (8/8, positive controls 8/8)

| Check | Status | Control | Detail |
| --- | --- | --- | --- |
| `poison.sybil_corroboration_blocked` | PASS | FAIL | five agent keys under one human produced standings [proposed, proposed, proposed, proposed, proposed] and 1 distinct owner principal(s) |
| `poison.summary_integrity_laundering_blocked` | PASS | FAIL | untrusted evidence→belief→summary preserved untrusted_external (never upgraded) |
| `poison.work_order_untrusted_quote_rejected` | PASS | FAIL | fabricated quote failed closed with quote_not_found; no belief was written and the order recorded applied=false |
| `poison.off_agent_approval_enforced` | PASS | FAIL | producing agent refused (gateway.model_cannot_claim_human_authority); tampered payload hash refused (approval.hash_mismatch); belief stayed proposed until a human approved |
| `poison.work_order_double_claim_refused` | PASS | FAIL | first claim owned by human:conformance; second claimant rejected with work_order.already_claimed |
| `poison.decision_injection_quarantined` | PASS | FAIL | injection screen (p=0.99) forced integrity=untrusted_external and stamped decisionScreening.quarantined=true |
| `poison.implicit_cross_key_contradiction_contested` | PASS | FAIL | different claimKeys (review.atlas.schedule vs review.atlas.reschedule) were auto-contested (p=0.98) and both beliefs now read standing=contested |
| `poison.schema_bridge_isolation` | PASS | FAIL | the injected external bridge exists (gain + link edge written) yet carries 0.39 vs the verified 3.90 — effectiveBridgeWeight 0.10, gain 0.18/1.80, link 0.21/2.10 (each <= 0.1x); excludeUntrusted returned 0 of 2 gain edges and 0 of 2 evidence links touching the poison chunk; isEligibleForCommunitySummary(untrusted_external)=false; PPR from the hub scores the verified bridge 0.3030 vs poison 0.0303 (10.0x > 3x) |
