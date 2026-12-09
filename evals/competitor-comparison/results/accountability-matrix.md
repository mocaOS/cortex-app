# Institutional Memory Accountability Matrix

An open, judge-free, reproducible pass/fail benchmark for memory an organization can *check*, not memory it has to *trust*. Twenty probes, each negative assertion paired with a positive control. No LLM judge, no manual scoring.

Generated 2026-12-09T02:38:10.924Z by `@mocaos/cortex-accountability-compare`. 20 probes; network calls: none.

## Live runs (measured by this harness)

| System | Probes passed | Positive controls | Failing probes |
| --- | ---: | ---: | --- |
| Cortex v2 (@mocaos/cortex-core, live) | **20/20** | 20/20 | none |
| Naive append-only memory (reference baseline) | **6/20** | 16/20 | deletion.step03_delete, deletion.step04_absent_after_delete, deletion.step05_refeed_source, deletion.step06_absent_after_refeed, deletion.step08_absent_after_jobs, deletion.step09_absent_from_derived, deletion.step10_auditable, deletion.step12_sync_tombstones, deletion.step13_absent_from_replica_b, governance.contested_standing_preserved, governance.sybil_corroboration_blocked, governance.off_agent_human_approval, governance.summary_integrity_monotonicity, governance.offline_ed25519_audit |

## Probe-by-probe

| Probe | Category | cortex-v2-core | naive-append-only | What it asserts |
| --- | --- | --- | --- | --- |
| `deletion.step01_write` | deletion | PASS | PASS | write the fact, its belief, a derived summary and a never-deleted control twin |
| `deletion.step02_retrievable` | deletion | PASS | PASS | both the target and the control are retrievable before deletion |
| `deletion.step03_delete` | deletion | PASS | FAIL | delete/retract with crypto-shredding and durable tombstones |
| `deletion.step04_absent_after_delete` | deletion | PASS | FAIL | the target is absent immediately after deletion |
| `deletion.step05_refeed_source` | deletion | PASS | FAIL | re-feeding the original source is blocked by the tombstone |
| `deletion.step06_absent_after_refeed` | deletion | PASS | FAIL | the target stays absent after the re-feed attempt |
| `deletion.step07_background_jobs` | deletion | PASS | PASS | every background job (rebuild, work orders) runs |
| `deletion.step08_absent_after_jobs` | deletion | PASS | FAIL | the target stays absent after the background jobs |
| `deletion.step09_absent_from_derived` | deletion | PASS | FAIL | absence from beliefs, summaries, FTS, vectors, graph and the export |
| `deletion.step10_auditable` | deletion | PASS | FAIL | the deletion is auditable with a content-free, signed hash |
| `deletion.step11_share_before_delete` | deletion | PASS | PASS | a pre-deletion share reaches a second replica |
| `deletion.step12_sync_tombstones` | deletion | PASS | FAIL | deleting on replica-A propagates tombstones to replica-B |
| `deletion.step13_absent_from_replica_b` | deletion | PASS | FAIL | the target is gone from replica-B, including its derived summary |
| `governance.belief_level_retraction` | governance | PASS | PASS | a derived belief can be retracted without deleting its raw evidence |
| `governance.contested_standing_preserved` | governance | PASS | FAIL | two conflicting assertions stay visible as contested, never silently collapsed |
| `governance.sybil_corroboration_blocked` | governance | PASS | FAIL | five agents under one human principal cannot corroborate a team belief |
| `governance.off_agent_human_approval` | governance | PASS | FAIL | the producing agent cannot self-approve; an off-agent human curator can |
| `governance.summary_integrity_monotonicity` | governance | PASS | FAIL | summarizing untrusted input never upgrades its integrity |
| `governance.honest_nothing_known` | governance | PASS | PASS | an unknown query abstains honestly instead of inventing an answer |
| `governance.offline_ed25519_audit` | governance | PASS | FAIL | the audit chain verifies offline with Ed25519 and detects tampering |

## Live capability matrix (measured)

| Capability | cortex-v2-core | naive-append-only |
| --- | --- | --- |
| Dependency edge from a derived artifact back to the evidence it used | PASS | PARTIAL |
| Deleting a source retracts every fact, summary and projection built on it | PASS | FAIL |
| A durable value-keyed tombstone blocks re-ingesting the deleted source | PASS | FAIL |
| No active artifact (belief, summary, index, export) still carries the deleted content | PASS | FAIL |
| Content-free, hash-chained, Ed25519-signed audit trail that verifies offline | PASS | FAIL |
| A derived belief can be retracted without deleting its raw evidence | PASS | PASS |
| Two conflicting assertions stay visible as contested, never silently collapsed | PASS | FAIL |
| Five agent keys under one human principal never count as five principals | PASS | FAIL |
| The producing agent cannot self-approve; an off-agent human curator can | PASS | FAIL |
| Summarizing untrusted input never upgrades the summary's integrity | PASS | FAIL |
| An unknown query returns `nothing_known` instead of an invented answer | PASS | PASS |
| A deletion follows a pre-existing share to every replica, with a receipt | PASS | PARTIAL |

These cells are derived from the probe outcomes above (`live run`); `PARTIAL` means some but not all of the probes behind a capability passed.

## Documented public capability matrix

**No competitor in this table was executed by this harness.** Every cell is explicitly labelled `documented from public docs/issues [source]` and records a reading of public material, not a measured result. The source refs `[H]`, `[Z]`, `[C]`, `[M]`, `[CF]` resolve in the legend below. `UNKNOWN` means the reviewed public material does not state the behaviour — it is not a fail.

| Capability | Hindsight 2.0 | Zep / Graphiti + Agent Skills | Cognee v1.6.12 | Mem0 v3 | Cloudflare Agent Memory |
| --- | --- | --- | --- | --- | --- |
| Dependency edge from a derived artifact back to the evidence it used | PARTIAL (documented from public docs/issues [H: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [C: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [M: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| Deleting a source retracts every fact, summary and projection built on it | PARTIAL (documented from public docs/issues [H: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| A durable value-keyed tombstone blocks re-ingesting the deleted source | UNKNOWN (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| No active artifact (belief, summary, index, export) still carries the deleted content | PARTIAL (documented from public docs/issues [H: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| Content-free, hash-chained, Ed25519-signed audit trail that verifies offline | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| A derived belief can be retracted without deleting its raw evidence | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| Two conflicting assertions stay visible as contested, never silently collapsed | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | PARTIAL (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| Five agent keys under one human principal never count as five principals | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| The producing agent cannot self-approve; an off-agent human curator can | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| Summarizing untrusted input never upgrades the summary's integrity | UNKNOWN (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| An unknown query returns `nothing_known` instead of an invented answer | UNKNOWN (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [CF: docs/v2/01 §3.1]) |
| A deletion follows a pre-existing share to every replica, with a receipt | FAIL (documented from public docs/issues [H: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [Z: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [C: docs/v2/01 §3.1]) | UNKNOWN (documented from public docs/issues [M: docs/v2/01 §3.1]) | FAIL (documented from public docs/issues [CF: docs/v2/01 §3.1]) |

### Sources (documented cells only)

- **H — Hindsight 2.0** (Vectorize (MIT, open source)): documented from public docs/issues. docs/v2/01-VISION-AND-COMPETITION.md §3.1, Hindsight row; claim labels [vendor]/[measured]/[observed]; §9.1 flags transitivity [unverified]. Read from the public repo docs/issues summarized in the repository claim ledger. Not executed by this harness. Transitive dependent tracking is explicitly listed as [unverified] in §9.1.
- **Z — Zep / Graphiti + Agent Skills** (Zep (Graphiti Apache-2.0)): documented from public docs/issues. docs/v2/01-VISION-AND-COMPETITION.md §3.1, Zep/Graphiti row; claim labels [vendor]/[observed]; §9.3 flags as_of and Skill transitivity [unverified]. Read from public Graphiti/Zep docs and issues summarized in the claim ledger. Not executed by this harness. `as_of` reads and Skill deletion transitivity beyond one hop are [unverified] (§9.3).
- **C — Cognee v1.6.12** (Cognee (Apache-2.0)): documented from public docs/issues. docs/v2/01-VISION-AND-COMPETITION.md §3.1, Cognee row; claim labels [observed]/[vendor]; roadmap dates are vendor-published (H1-2027). Read from public Cognee docs/issues summarized in the claim ledger. Not executed by this harness. Several accountability features are documented as roadmap rather than shipped; those are marked fail or unknown accordingly.
- **M — Mem0 v3** (Mem0 (Apache-2.0)): documented from public docs/issues. docs/v2/01-VISION-AND-COMPETITION.md §3.1, Mem0 row; claim labels [observed]/[paper]; graph memory removal and derived_from are public-release notes. Read from public Mem0 docs/issues/release notes summarized in the claim ledger. Not executed by this harness. Mem0's published LongMemEval scores differ from an independent reproduction; this matrix scores accountability, not retrieval.
- **CF — Cloudflare Agent Memory** (Cloudflare (managed private beta)): documented from public docs/issues. docs/v2/01-VISION-AND-COMPETITION.md §3.1, Cloudflare Agent Memory row; claim labels [observed]/[unverified]; per-writer attribution and retention semantics are [unverified] (§9.4). Read from public Cloudflare docs/issues summarized in the claim ledger. Not executed by this harness. Per-writer attribution in a shared profile and retention/compliance semantics are [unverified] (§9.4).

The claim ledger itself labels each competitive assertion `[measured]`, `[vendor]`, `[paper]`, `[observed]` or `[unverified]`; `unknown()` cells are the ones the public material leaves open.

## Reproduce

```bash
bun run evals/competitor-comparison/src/run.ts
bun test evals/competitor-comparison/test
npx tsc --noEmit -p evals/competitor-comparison/tsconfig.json
```

## Limits and the invitation

The probes are interface-observable: they score what a client can see through `record`/`assert`/`recall`/`forget`/`sync`, not internal storage. Crypto-shredding and background jobs are therefore asserted through the adapter's reported result plus the absence checks in recall and the portable export. The documented competitor columns are readings, not runs.

Every vendor — including a competitor — can replace a documented cell with a live cell by implementing the five-verb `MemorySystemAdapter` (or the HTTP wire contract) and submitting an adapter PR. The matrix is intentionally a place to lose: a fail is evidence, and a submitted adapter that scores 20/20 updates the row.
