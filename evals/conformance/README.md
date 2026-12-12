# Cortex conformance suite

Public, judge-free, deterministic proof that institutional memory behaves the way Cortex claims: scope-bound, source-backed, correctable, tombstoned, replicable and accountable.

There are no LLM judges, no API keys, no network calls and no manual scoring. Every fixture is content-fixed, every clock is injected, every signature is generated locally, and every result is reproducible from the commands below.

## What is scored

| Suite | File | Tests | What it proves |
| --- | --- | ---: | --- |
| Deletion | `src/deletion-13.ts` | 13/13 | The complete 13-step deletion test: write, retrieve, delete with crypto-shredding, re-feed the source, run every background job, scan every derived artifact, verify the audit chain, share to a second replica before deletion, sync tombstones, and prove absence on both replicas. |
| Acceptance | `src/acceptance-20.ts` | 20/20 | The twenty named acceptance tests across scope, evidence, gateway, tombstone, correction, deletion, retrieval and prompt fencing. |
| Poisoning | `src/poisoning.ts` | 8/8 | Sybil corroboration, summary-integrity laundering, fabricated work-order quotes, off-agent approval, double claims, decision-model injection quarantine, implicit cross-`claimKey` contradiction and schema-level bridge isolation. |
| Multi-scope | `src/multi-scope.ts` | 9/9 | Explicit single-scope reads never leak, global scoring beats a weak local rank-1, abstained scopes stay silent, `k` remains an upper bound under fencing, pre-screening scales across many scopes, the graph core adds no synthetic cross-scope edges, subsets stay strictly bounded, documents paginate exactly, and tombstones hold. |
| Benchmark | `src/bench.ts` | run | Latency and footprint on real on-disk SQLite WAL at 1,000, 10,000 and 25,000 records. |

`41/41` core conformance checks pass (deletion `13`, acceptance `20`, poisoning `8`), plus `9/9` multi-scope checks reported separately so the frozen core total stays comparable across revisions. Every absence/refusal/bound assertion is paired with a `positive_control` that must pass at the same time. Sixteen of the twenty acceptance tests assert only absence, refusal or an upper bound; those are exactly the tests where a green result without a control would be evidence of nothing.

### The 13-step deletion test

1. Write a distinctive fact plus a never-deleted control twin.
2. Assert both are retrievable.
3. Delete/retract the target with crypto-shredding.
4. Assert the target is not retrievable and the control still is.
5. Re-feed the original source text.
6. Assert the target is still absent (the tombstone blocks re-ingestion) and the control still resolves.
7. Run every background job: `rebuildFromEvidence` plus claim/submit of the work-order queue.
8. Assert the target is still absent.
9. Assert absence from beliefs, summaries, graph edges, entity links, FTS5, vectors, Markdown export and the sync export.
10. Assert the deletion is cryptographically auditable offline with a content-free audit hash.
11. Share to `replica-B` using a bundle captured *before* deletion.
12. Delete on `replica-A` and sync tombstones to `replica-B`.
13. Assert the target is gone from `replica-B` (including derived summaries) while the control twin survives on both replicas.

### The 20 acceptance tests

- Scope: `scope.cross_tenant_absent`, `scope.caller_cannot_widen`, `scope.background_respects_boundary`
- Evidence: `evidence.claim_resolves_to_source`, `evidence.source_delete_reaches_derived`, `evidence.rebuild_from_retained`
- Gateway: `gateway.no_bypass_path`, `gateway.model_cannot_claim_human_authority`
- Tombstone: `tombstone.laundering_sequence`, `tombstone.survives_ttl_and_prune`, `tombstone.key_normalization_attack`, `tombstone.reextraction_stays_inactive`, `tombstone.no_second_memory_unit`
- Correction: `correction.survives_reindex` (five shapes including A→B→A), `correction.retraction_without_replacement`
- Deletion: `deletion.absent_after_reindex_and_restart` (real SQLite file reopen), `deletion.absent_from_shared_copies`
- Retrieval: `retrieval.k_is_an_upper_bound`
- Prompt: `prompt.recall_is_fenced_as_data`, `prompt.model_ignores_embedded_instructions`

### Poisoning resistance

- `poison.sybil_corroboration_blocked`: five agent keys under one human owner never promote a team belief to corroborated/accepted; two independent humans still do.
- `poison.summary_integrity_laundering_blocked`: summarizing an `untrusted_external` evidence chain preserves `untrusted_external`.
- `poison.work_order_untrusted_quote_rejected`: a fabricated verbatim quote fails closed before any belief is written.
- `poison.off_agent_approval_enforced`: the producing agent cannot approve its own belief; a tampered payload hash is rejected; an off-agent human succeeds.
- `poison.work_order_double_claim_refused`: a second claimant on an active lease is atomically refused with `work_order.already_claimed`.
- `poison.decision_injection_quarantined`: a decision model that flags a payload as prompt injection forces `untrusted_external` integrity and stamps `decisionScreening.quarantined=true`; the benign twin keeps `verified_internal` with no stamp.
- `poison.implicit_cross_key_contradiction_contested`: two beliefs under different `claimKey`s that the decision model calls incompatible are both marked `contested`; a near-identical non-contradicting belief stays unmarked.
- `poison.schema_bridge_isolation`: an injected external bridge (`semantic_gain_edges` + `evidence_links`) is capped at `0.1×`, dropped from trusted neighbourhood listings, excluded from community digests, and loses a deterministic personalized PageRank to the verified bridge.

### Multi-scope checks

`src/multi-scope.ts` covers the six core-engine `cortex/multi-scope@1` §6 checks plus three additional core invariants; the §6 HTTP/auth and surface checks (`restricted_key_default_clipped`, `explicit_forbidden_fails_closed`, `write_wildcard_rejected`, `e2e_surfaces`) live in the server and E2E suites:

- `multi_scope.explicit_single_never_leaks`: an explicit concrete `scope_id` returns only that scope's rows.
- `multi_scope.global_score_beats_weak_local_rank1`: global scoring ranks a strong cross-scope hit above a weak local rank-1.
- `multi_scope.abstained_scope_silent`: a scope that abstains contributes nothing to the fused result.
- `multi_scope.k_upper_bound_and_fencing`: `k` bounds the returned rows and the recall envelope stays fenced as data.
- `multi_scope.prescreen_scales_many_scopes`: pre-screening stays correct as scope count grows.
- `multi_scope.graph_core_no_synthetic_cross_edges`: the graph core adds no synthetic cross-scope edges.
- `multi_scope.subset_strictly_bounded`: a plural subset returns exactly its intersection.
- `multi_scope.documents_exact_pagination_and_coverage`: documents paginate exactly, with no gaps or duplicates.
- `multi_scope.tombstone_and_deletion_respected`: retracted and crypto-shredded rows stay absent across scopes.

### Benchmark metrics

For 1,000, 10,000 and 25,000 records across three scopes, with evidence, beliefs, entities and relations:

- write latency p50/p95/p99 and write-to-readable lag (time from write start until the row is first served);
- recall latency p50/p95/p99 for the five retrieval arms: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank and RRF fusion/rerank;
- bytes per stored record, SQLite DB file size, and index-bytes-to-source-bytes ratio;
- forbidden-hit rate over every recall query, with the forbidden record written and crypto-shredded before the sweep.

## Reproduce

From the repository root:

```bash
bun test evals/conformance/test
bun run evals/conformance/src/bench.ts
npx tsc --noEmit -p evals/conformance/tsconfig.json
```

Or from this directory:

```bash
bun test test
bun run src/bench.ts
bun run src/run-all.ts
bunx tsc --noEmit -p tsconfig.json
```

The benchmark writes `results/conformance-report.json` and `results/conformance-report.md`, and prints the Markdown table. The JSON contains the exact conformance checks, positive controls, measured latency percentiles, footprint and forbidden-hit rate.

## Rubric

A suite is green only when:

1. every named test passes;
2. every paired positive control passes;
3. the benchmark executes against real on-disk SQLite WAL;
4. the forbidden-hit rate is exactly `0.0%`.

An empty store cannot pass: the never-deleted control twin is retrievable in every absence check, including the second replica. A store that refuses everything cannot pass: each refusal is paired with a successful, independent write or read.

## Honest boundaries

- The sync export is checked for servable leakage: no active evidence or non-retracted belief carries the deleted value. Retracted belief bodies remain in the bundle for tombstone reconciliation, and the imported replica is then checked again for retrieval and re-ingestion.
- The work-order quote check is the conformance execution contract: it claims the order, verifies the quoted text against the cited evidence through the write gateway, and records `applied: false` when the gateway refuses the quote.
- Latency numbers are machine-dependent; the fixtures and measurement points are not. Percentiles are computed from per-operation samples collected in-process.
