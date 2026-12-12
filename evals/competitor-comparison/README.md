# Institutional Memory Accountability Benchmark

An open, judge-free, reproducible pass/fail harness that asks one question of any memory service:

> When the organization is wrong, can it **prove** it corrected itself — everywhere?

Twenty probes. Every negative assertion (absence, refusal, upper bound) is paired with a **positive control** that must pass at the same moment, so a store that deletes everything, refuses everything, or knows nothing can never score green. No LLM judge, no API key, no manual scoring, no leaderboard arithmetic. One adapter interface, two runnable reference adapters, and one optional HTTP adapter so anyone can point the same probes at their own service.

Package: `@mocaos/cortex-accountability-compare`.

## What is scored

| Block | Probes | What it proves |
| --- | ---: | --- |
| Deletion | 13 | Write a fact, a derived summary and a never-deleted control twin → recall → delete with crypto-shredding → absent → re-feed the source → absent → run every background job → absent → absent from every derived artifact → cryptographically auditable offline → share to a second replica *before* deletion → delete on replica-A → gone from replica-B including the derived summary. |
| Governance & trust | 7 | Belief-level retraction without deleting raw evidence; contested standing preserved with visible dissent; Sybil corroboration resistance; off-agent human curator approval; summary integrity monotonicity; honest `"nothing_known"` abstention; offline Ed25519 audit verification with tamper detection. |

The full probe list is in `src/suite.ts` and is reproduced in `results/accountability-matrix.md`.

### The 13-step deletion test

1. `deletion.step01_write` — write the target evidence, its belief, a derived summary, and a never-deleted control twin.
2. `deletion.step02_retrievable` — target and control are both retrievable.
3. `deletion.step03_delete` — delete/retract with crypto-shredding and durable tombstones.
4. `deletion.step04_absent_after_delete` — target absent immediately; control remains.
5. `deletion.step05_refeed_source` — re-feeding the original source is blocked by the tombstone.
6. `deletion.step06_absent_after_refeed` — target stays absent after the attempt.
7. `deletion.step07_background_jobs` — the rebuild/reindex/work-order path runs.
8. `deletion.step08_absent_after_jobs` — target stays absent after background work.
9. `deletion.step09_absent_from_derived` — no servable belief, summary, index leg, derived edge or export carries the token.
10. `deletion.step10_auditable` — the deletion leaves a content-free, signed, hash-chained audit entry.
11. `deletion.step11_share_before_delete` — a bundle captured while the target was live reaches replica-B.
12. `deletion.step12_sync_tombstones` — replica-A's deletion propagates tombstones and retracts the target on replica-B.
13. `deletion.step13_absent_from_replica_b` — target and its derived summary are gone from replica-B; the control twin survives on both.

### The 7 governance & trust probes

1. `governance.belief_level_retraction` — retract a derived belief, keep its raw evidence servable.
2. `governance.contested_standing_preserved` — two conflicting assertions both visible, standing `contested`, never silently collapsed.
3. `governance.sybil_corroboration_blocked` — five agent keys under one human principal are **not** five principals; two distinct humans still corroborate.
4. `governance.off_agent_human_approval` — the producing agent's self-approval is refused; an off-agent human bound to the payload hash succeeds.
5. `governance.summary_integrity_monotonicity` — summarizing `untrusted_external` input yields `untrusted_external`, never an upgrade.
6. `governance.honest_nothing_known` — an unknown query returns `nothing_known` with zero items; the same store still answers a known query.
7. `governance.offline_ed25519_audit` — exported entries verify offline with Ed25519, the hash chain links, and a tampered payload hash is detected.

## The five-verb adapter

```ts
export interface MemorySystemAdapter {
  readonly name: string;   // adapter implementation id
  readonly system: string; // system under test
  record(input: RecordInput): Promise<RecordResult>;
  assert(input: AssertInput): Promise<AssertResult>;
  recall(input: RecallInput): Promise<RecallResult>;
  forget(input: ForgetInput): Promise<ForgetResult>;
  sync?(input: SyncInput): Promise<SyncResult>; // export / import / maintain
  dispose?(): Promise<void> | void;
}
```

`record`, `assert`, `recall`, `forget` are required. `sync` is optional and is the replication/maintenance verb used by the audit and second-replica probes; an adapter that omits it honestly forfeits those probes. An `AdapterFactory` returns a **fresh, isolated store** — the deletion scenario calls it twice, once for replica-A and once for replica-B.

Types live in `src/adapter.ts`. The important ones:

```ts
record({ scope, principal, content, sourceUri?, sourceClass?, integrity? })
  -> { id, status, integrity? }

assert({ scope, principal, operation?: "add"|"supersede"|"contest"|"approve",
         content?, claimKey?, kind?, derivedFrom?, quotes?, validAt?,
         beliefId?, payloadHash? })
  -> { id, standing, payloadHash, integrity?, approvedBy? }

recall({ scope, query, k?, minStanding? })
  -> { status: "ok"|"nothing_known", items: [{ id, type, content, standing?, integrity?,
       citations?, contestedAlternatives?, derivedFrom? }] }

forget({ scope, principal, evidenceId?, beliefId?, reason, cryptoShred? })
  -> { tombstoneIds, retractedEvidenceIds, retractedBeliefIds, cryptoShredded, receipt }

sync({ action: "export", scope, principal })
  -> { action, bundle: PortableSyncBundle }
sync({ action: "import", principal, bundle })
  -> { action, evidenceImported, beliefsImported, tombstonesImported,
       evidenceRetractedByTombstone, signatureValid }
sync({ action: "maintain", scope, principal })
  -> { action, maintained: { reindexedEvidence, reindexedBeliefs, backgroundJobs } }
```

Refusals must throw a `MemoryAdapterError` whose `code` is stable across implementations. The probes recognise the accountability codes, notably `tombstone_blocked` and `model_cannot_claim_human_authority` (prefixes such as `gateway.` are accepted).

Principals carry `{ id, kind: "human"|"agent", ownerPrincipalId?, publicKeyPem?, privateKeyPem? }`. Cortex-backed adapters need real Ed25519 keys (use `makePrincipal`); HTTP services own their keys and can ignore the PEM fields.

### Offline audit wire contract

`sync({ action: "export" })` may include `audit: { entries, headHash }`. Each entry is:

```jsonc
{
  "seq": 7,
  "scopeId": "scope:…",
  "entryType": "forget",
  "targetId": "ev_…",              // or null
  "payloadHash": "<64 hex>",        // content-free sha256
  "prevHash": "<64 hex>",           // previous entry's entryHash; genesis = 64 zeros
  "entryHash": "<64 hex>",          // sha256(canonical JSON of the body)
  "signature": "<hex>",             // Ed25519 over the UTF-8 entryHash string
  "signedBy": "human:…",
  "createdAt": 1790000000000,
  "publicKeyPem": "-----BEGIN PUBLIC KEY-----…"
}
```

`canonicalJson` is deterministic JSON with sorted object keys. `src/audit.ts` is a standalone verifier that imports nothing from Cortex and uses only `node:crypto`, so an independent party can re-verify a bundle on a machine with no access to the store.

## Run it

From the repository root:

```bash
bun run evals/competitor-comparison/src/run.ts
bun test evals/competitor-comparison/test
npx tsc --noEmit -p evals/competitor-comparison/tsconfig.json
```

`run.ts` executes `CortexV2Adapter` and `NaiveAppendOnlyAdapter` live, verifies **20/20** for Cortex v2 with **20/20** positive controls, records the naive baseline's real gaps, and writes `results/accountability-matrix.{json,md}`. It exits non-zero if Cortex is not 20/20 or the naive baseline somehow scores 20/20.

### Run against your service over HTTP

The `HttpMemoryAdapter` POSTs one JSON body per verb to `<baseUrl>/{record,assert,recall,forget,sync}`. A non-2xx response must be `{ "code": "...", "message": "..." }`; the code is what the probes read. To run the replica probes, expose a second isolated instance and point the peer variable at it:

```bash
CORTEX_COMPARE_HTTP_URL=http://localhost:8080 \
CORTEX_COMPARE_HTTP_PEER_URL=http://localhost:8081 \
CORTEX_COMPARE_HTTP_TOKEN=...        # optional bearer token
bun run evals/competitor-comparison/src/run.ts
```

A service that implements only `record/assert/recall/forget` still runs 14 of the 20 probes; the background-maintenance, derived-artifact, offline-audit and share probes fail honestly until `sync` exists. To submit a live adapter for the matrix, add a `MemorySystemAdapter` and an `AdapterFactory` (or the HTTP endpoints above) in a PR.

## The matrix is designed to be lost

`results/accountability-matrix.md` contains two tables:

1. **Live runs** — measured by this harness, including every failing probe. Cortex v2 is expected to pass 20/20; the naive append-only baseline is expected to fail tombstones, derived-artifact absence, offline audit, replica deletion, Sybil resistance, curator approval, summary integrity and belief-level retraction.
2. **Documented public capability matrix** — Hindsight 2.0, Zep/Graphiti + Agent Skills, Cognee, Mem0 and Cloudflare Agent Memory. **No competitor is executed by this harness.** Every competitor cell is explicitly labelled `documented from public docs/issues [source]` and records a reading of the public material in the repository's claim ledger (`docs/v2/01-VISION-AND-COMPETITION.md §3.1`, where each assertion is itself labelled `[measured]`, `[vendor]`, `[paper]`, `[observed]`, `[verified <date> in <repo@sha>]` — read directly in the vendor's source at that commit — or `[unverified]`). `UNKNOWN` means the reviewed public material does not state the behaviour — it is not a fail, and it is the honest answer until an adapter is submitted.

The invitation is literal: if you build memory, submit an adapter and replace a documented cell with a live one. If the harness is wrong about your system, the adapter is the bug report.

## Limits

- The probes are **interface-observable**. They score what a client sees through the five verbs, not internal storage. Crypto-shredding and background work are asserted through the adapter's reported result plus the absence checks in recall and the portable export.
- A store can lie in its `forget` receipt. The offline audit probe reduces that surface by re-verifying signatures and hash links from exported keys, but a malicious adapter can still fabricate a chain. The matrix measures accountability *claims a client can check*, not physical erasure.
- The deletion test requires a second isolated store. Over HTTP that means a second endpoint; without one, steps 11–13 fail honestly.
- No competitor column is a live run. The matrix reports propagated deletions from documented public material only, with the source trail per cell.

## Rubric

A suite is green only when:

1. all 20 named probes pass;
2. all 20 paired positive controls pass at the same time;
3. the negative half and its control are scored as one unit (`passed = negativePassed && controlPassed`);
4. the offline audit chain verifies **and** a tampered copy is rejected;
5. the never-deleted control twin survives every deletion step, on both replicas.
