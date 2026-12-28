# Cortex v2 Architecture Contract

This document states what Cortex v2 must do, where each behaviour lives, and how
a new implementation is introduced. Intent is captured as numbered obligations,
compiled into units and boundaries, and judged by a frozen gate. Code may change;
these promises may not change silently.

Companion references: `ENGINEERING-METHOD.md` for the doctrine,
`EVALUATION-STATS.md` for how obligations are measured,
`EXECUTION-GRAPHS.md` for bounded multi-agent work, `docs/v2/00-INDEX.md` for the
product specification.

## 1. Working terms

- **Unit** — a capability that can change coherently, even inside one process.
- **Boundary** — the supported interaction across which consumers do not need
  coordinated implementation changes.
- **Contract** — the boundary's behavioural and state obligations, not merely a
  type signature.
- **Oracle** — the justified source of expected behaviour.
- **Gate** — the versioned selection of required checks for a named stage.
- **Candidate** — the implementation and built artifacts being judged.
- **Receipt** — a retained record of an execution or judgment, with inputs,
  outcome and limits.
- **Survival pack** — what remains sufficient to run the obligations when the
  selected implementation is unavailable.

## 2. Obligations

Status vocabulary: `accepted` (a promise this version must honour), `observed`
(measured in the running system), `proposed` (intent not yet implemented),
`demonstrated` (proved by a substitution or reconstruction experiment).

| ID | Obligation | Why it exists | Source of truth | Status |
| --- | --- | --- | --- | --- |
| OB-01 | No belief exists without at least one immutable, signed evidence record. | An unsupported claim is the failure this product removes. | `recordEvidence` → `belief.evidence_ids` | accepted |
| OB-02 | Every mutation passes one write path; no module writes state directly. | Cascades, audit and policy cannot be enforced on bypassed writes. | `WriteGateway` (`gateway.no_bypass_path`) | accepted |
| OB-03 | Evidence is content-addressed (SHA-256 over canonical JSON) and Ed25519-signed with a named principal. | Identity and tamper evidence must survive storage moves. | evidence envelope | accepted |
| OB-04 | A cited quote is verified against the stored evidence; the citation is never assumed true. | Silent quote drift turns provenance into decoration. | `cited` verification in assertion | accepted |
| OB-05 | Beliefs carry valid time and recorded time; recall honours an `as_of` filter on both. | Institutional knowledge is asked about the past, not just now. | bi-temporal columns | accepted |
| OB-06 | Standing is earned through policy, not asserted by a writer: `proposed`, `corroborated`, `accepted`, `contested`, `superseded`, `retracted`. | Trust must be a property of process, not of the caller. | standing transition table | accepted |
| OB-07 | Acceptance policy is scoped: `private` auto-accepts, `team` needs two distinct principals or evidence roots, `org` needs off-agent human approval bound to the payload hash. | Sybil and impersonation resistance. | scope policy evaluation | accepted |
| OB-08 | A corrective withdrawal cascades deterministically: withdraw, rebuild from retained support, republish what predecessors no longer close; independently supported beliefs survive. | Stale belief without its reasons creates compounding error. | `DerivationTMS` | accepted |
| OB-09 | Deletion is a value-keyed, normalized, scoped rejection ledger that survives TTL, prune, reindex and restart, and is never itself retrievable. | "Forget" that a reindex undoes is a broken promise. | `tombstones` + normalization | accepted |
| OB-10 | Per-record encryption keys make crypto-shredding real: destroying the key leaves the signed hash and audit chain intact while payload recovery becomes impossible. | GDPR erasure without rewriting history. | `encryption_keys` | accepted |
| OB-11 | The mutation audit log is append-only, hash-chained, signed and content-free. | Verifiable history without leaking content. | `audit_log` | accepted |
| OB-12 | Retrieval is evidence-first and honest: hybrid arms fused by reciprocal rank, scope filtered before top-k, `as_of` aware, framed as data with `instruction: false`, and allowed to answer "nothing known". | A confident wrong answer is worse than abstention. | recall pipeline | accepted |
| OB-13 | Every stored vector records its embedder identity and dimension; cross-embedder comparison is refused. | Mixed embedding spaces produce silent nonsense. | vector stamping | accepted |
| OB-14 | Retrieval is deterministic and bounded: fixed damping `d = 0.5`, iteration cap, tolerance `1e-6`, deterministic tie-breaking. | Reproducible ranking is a testability requirement. | `RetrievalPPR` | accepted |
| OB-15 | The MCP surface is exactly eight tools on a stable protocol version with fallbacks, and unknown capabilities degrade in typed fashion rather than failing open. | Harnesses must integrate without negotiating internals. | `packages/mcp` | accepted |
| OB-16 | Sync and import preserve identity, provenance and tombstones; both are idempotent and resumable. | Replication that duplicates or resurrects data is corruption. | `packages/sync` (`@mocaos/cortex-sync`) + streaming checkpointed `import-v1` (`packages/core/src/v1-importer.ts`, `import_checkpoints`, `docs/v2/21-PERFORMANCE-AND-OPERATIONS.md` §2) | accepted |
| OB-17 | Multi-scope reads default to the caller's full authorized scope set, accept explicit scope subsets or `"*"`, clip wildcards strictly to the API-key allowlist, fail closed (`403 scope_forbidden`) on any unauthorized explicit scope, rank across scopes on globally comparable signals, and keep all writes and graph derivations strictly single-scope. | Operators organize repos one per scope and need both focused subset search and full-Cortex search without reintroducing leaky collections. | `multi-scope.ts`, `auth.ts`, `docs/v2/20-MULTI-SCOPE-SEARCH.md` | accepted |

### Proposed additions · 28 December 2026

These obligations belong to the [continuous learning proposal](../v2/27-CONTINUOUS-LEARNING.md). They are not claims about released behavior.

| ID | Obligation | Why it exists | Source of truth | Status |
| --- | --- | --- | --- | --- |
| OB-18 | A host event may be saved, promoted, shared or sent for inference only under the current grant for that purpose. Retrying a delivery cannot produce another logical effect. | A transcript is neither permission nor independent evidence. | Core admission, session capture and continuity grants | proposed |
| OB-19 | Interrupted learning work is recoverable and bounded. Only a current lease generation may publish an effect, once, against the intended inputs. | A crashed or late worker must neither strand nor overwrite a correction. | WriteGateway work orders and worker publication | proposed |
| OB-20 | An answer or maintained brief exposes only relevant, current support permitted by the request. Changes to either existing support or membership invalidate affected conclusions before reuse. | New exceptions can invalidate a complete answer without deleting any old source. | Core page projection, recall finalization and pre-action validation | proposed |
| OB-21 | A learned recommendation is advisory, version-bound and reversible. Its measured utility, current applicability and policy approval must each hold independently. | Repetition or a positive rating cannot authorize an action. | Core procedure eligibility, outcome ledger and retirement | proposed |

## 3. Units and boundaries

Each row names what a consumer may rely on, what is free inside, and the
observable obligations that survive replacement.

### Storage

- **Responsibility:** durable tables, FTS5 indexes, WAL, vectors, derivation
  edges, tombstones, audit chain.
- **Boundary:** engine-level reads return typed records; writes are never issued
  outside the gateway. Consumers do not see SQL.
- **Owner:** core engine. **Lifetime:** slow layer.
- **Free inside:** table layout, index strategy, prepared-statement caching.
- **Must survive:** OB-03, OB-05, OB-09, OB-10, OB-11.

### WriteGateway

- **Responsibility:** the single mutation path — validation, policy evaluation,
  standing transitions, derivation updates, audit append, rejection-ledger
  consultation.
- **Boundary:** one typed method per mutation; returns the affected ids and the
  policy decision that permitted it.
- **Owner:** core engine. **Lifetime:** slow layer.
- **Free inside:** ordering of internal steps, transaction shape.
- **Must survive:** OB-02, OB-04, OB-06, OB-07, OB-08.

### Embedder

- **Responsibility:** text to vector, batch mode, binary quantization helpers,
  optional HTTP-backed implementation.
- **Boundary:** `id`, `dim`, `embed`, `embedBatch`; the stored stamp is the
  contract.
- **Owner:** core engine. **Lifetime:** shared layer.
- **Free inside:** model choice, hashing scheme, quantization details.
- **Must survive:** OB-13, OB-14.

### RetrievalPPR

- **Responsibility:** five-arm hybrid retrieval, reciprocal-rank fusion,
  bounded boosts, personalized PageRank over the evidence/belief/entity graph,
  data-envelope framing, abstention.
- **Boundary:** recall request in, ranked items plus honesty marker out.
- **Owner:** core engine. **Lifetime:** shared layer.
- **Free inside:** arm weights, boost magnitudes, fusion constants, seed rules.
- **Must survive:** OB-12, OB-14. Ranking changes require a retrieval gate.

### DerivationTMS

- **Responsibility:** provenance DAG, withdrawal cascade, counterfactual
  survival, predecessor closure, republish ordering.
- **Boundary:** withdraw/retract in, affected belief set and audit entries out.
- **Owner:** core engine. **Lifetime:** slow layer.
- **Free inside:** traversal order, batching, rebuild scheduling.
- **Must survive:** OB-08, OB-11.

### Sync

- **Responsibility:** replica bundles, tombstones, monotonic heads, idempotent
  apply.
- **Boundary:** bundle in, applied head and conflict report out.
- **Owner:** core engine. **Lifetime:** slow layer.
- **Free inside:** transport, compression, transfer format.
- **Must survive:** OB-09, OB-16.

### MCP

- **Responsibility:** the eight-tool surface, protocol versions, structured
  output, sessionless transport, stdio fallback.
- **Boundary:** tool name, input schema, output schema, error taxonomy.
- **Owner:** `packages/mcp`. **Lifetime:** slow layer for names and schemas,
  shared layer for transport details.
- **Free inside:** handler structure, transport implementation.
- **Must survive:** OB-15, plus tool-level behaviour delegated to the engine.

### Adapters

- **Responsibility:** Pi extension, Hermes memory provider, future harnesses.
- **Boundary:** the harness's own lifecycle contract; adapters translate, they
  never reimplement policy.
- **Owner:** `packages/adapters/*`. **Lifetime:** fast to shared layer.
- **Free inside:** packaging, install layout, lifecycle hooks.
- **Must survive:** whatever they project — standing, citations, abstention,
  fail-closed checkpoints.

## 4. Slow and fast layers

| Layer | Examples | Change cadence | Required evidence |
| --- | --- | --- | --- |
| Slow | evidence envelope, tombstone and audit formats, schema ids, MCP tool names, on-disk state | months to years | compatibility direction proofs, migration rehearsal, retirement horizon |
| Shared | retrieval policy, acceptance policies, adapters, SDK and CLI surfaces, projections | weeks to months | contract and integration gate, version awareness |
| Fast | ranking constants, prompts, portal presentation, internal helpers | days | focused behavioural gate, fast feedback |

A one-line change to a slow-layer format is a slow-layer change. Pace follows
the dependency position and reversal cost, not the diff size.

## 5. Introduction pipeline

Eight gates for one slice. Each has an output and an advance condition; a gate
can be satisfied by existing accepted records, but it cannot be skipped silently.

| Gate | Output | Advance condition |
| --- | --- | --- |
| 0 Baseline | Scope, tree state, input identities, existing failures | Prerequisites understood for this slice |
| 1 Intent | Preserved promises, accepted delta, affected obligation ids | Contradictions resolved; acceptance testable |
| 2 Target | Unit, boundary, consumers, pace, recovery | Ownership and compatibility defined |
| 3 Oracle | Frozen gate, required selection, baseline result | Expected behaviour justified; failure channels observable |
| 4 Implementation | Smallest justified candidate and build artifact | Structural and implementation checks pass |
| 5 Evaluation | Integrated behavioural result and disposition | Required checks and accepted differences satisfied |
| 6 Introduction | Release or qualified handoff | Artifact and state compatibility satisfied |
| 7 Observation | Runtime evidence, corrected knowledge, new cases | Representative observation supports continued use |

Freeze the executable gate before judging the candidate. Record each unit's
stage separately: one success does not advance a whole campaign.

## 6. Diagnose before repair

| Failure | Next action |
| --- | --- |
| Candidate violates accepted intent | Repair the candidate with a predicted discriminating observation |
| Missing or contradictory promise | Return to intent resolution |
| Wrong boundary or ownership | Revise target and scope explicitly |
| Bad fixture, adapter, comparator or report | Repair the evaluation machinery; keep the candidate |
| Environment or capacity failure | Restore prerequisites or record blocked verification |
| Budget exhausted, uncertainty unbounded | Preserve the working baseline and a precise resumable handoff |

## 7. Invalidation edges

```text
intent → architecture and contracts → implementation units
intent and contracts → evaluations and documentation
implementation plus build inputs → deployable artifact
artifact plus gate, fixtures and environment → judgment
deployed artifact plus runtime evidence → operational claim
```

An edge means revalidation may be required, not regeneration. Changed oracle,
dataset, model, environment or contract invalidates the judgment, not
necessarily the candidate. Classify the change, traverse affected edges, mark
claims stale, run the required checks, leave the rest alone.

## 8. The next-change test

Before an architectural investment, predict and record:

- which likely change becomes easier;
- which obstacle disappears;
- which observation would support the claim;
- which consumers would need to change if the boundary is wrong.

Compare against a normal patch or deliberate retention. A design that cannot
name its falsifiable hypothesis is a preference, not a decision.

## 9. Retirement

A path is retired only with a consumer inventory, an isolation proof and a
recovery path. For in-graph artefacts the cascade is the retirement: withdraw,
rebuild, republish. For code the order is the same: find consumers, prove
isolation, remove, verify remaining obligations. Temporary mechanisms state their
exit condition in the change that introduces them; one that outlives its
condition is compacted away with a revisit trigger recorded.
