# 02 — The Record and Derivation Model

**Normative.** Keywords MUST / MUST NOT / SHOULD follow RFC 2119. Schema identifiers: `cortex/record@2` (this document), `cortex/recall@2` (doc 03). Implementation surface: `@mocaos/cortex-core`.

This document defines the only objects that persist: **Evidence**, **Belief**, **Derivation**, **Tombstone**, **AuditEntry**, and four **coordination records**. Everything else — FTS rows, vectors, entity nodes, Markdown files, sync bundles — is derived and rebuildable.

---

## 1. Canonicalisation, hashing, signing

One canonicalisation function exists in the codebase (`canonicalize`, doc 03 §9). A second implementation is a bug: signatures are only as good as the byte agreement between producer and verifier.

**C-1 — Encoding.** Records are UTF-8, NFC-normalised, keys sorted by UTF-16 code unit, no insignificant whitespace, integers only (no floats in hashed positions), `null` omitted, arrays order-preserving unless a field is declared `SET`. Output is a byte string; `sha256Hex` is over exactly those bytes.

**C-2 — Domain separation.** Every signature input is `domain || "\n" || canonical(payload)` with `domain ∈ {cortex/evidence/v2, cortex/belief/v2, cortex/tombstone/v2, cortex/audit/v2, cortex/approval/v2, cortex/sync/v2, cortex/work/v2}`. A belief signature MUST NOT verify as a tombstone signature. This closes cross-type replay, which is how most "we sign records" claims quietly fail.

**C-3 — Keys.** Ed25519 (`generateKeyPairSync("ed25519")`), one keypair per principal, `keyId = sha256(publicKeyPem)[0..16]`. A principal is `{principalId, kind: human|agent|curator|service, publicKeyPem, machineId?, ownerPrincipalId?}`. `ownerPrincipalId` is what makes Sybil resistance possible: a fleet of five agents under one human counts as **one** distinct principal (doc 05 §5).

**C-4 — Monotonic sequence.** Every signed record carries `seq`: a strictly increasing integer per `(scopeId, authorPrincipalId)`. Gaps are legal (failed writes); duplicates are not (replay) and a `(seq, hash)` divergence from the same author is **equivocation** and MUST quarantine the author's records (doc 02 §10.3).

**C-5 — Payload hashing.** `payloadHash = sha256("cortex/approval/v2\n" || canonical({scopeId, claimKeyNorm, valueHash, validAt, derivedFrom sorted}))`. Approval is bound to this hash, not to a belief id, so a post-approval content change invalidates the approval.

**C-6 — One field vocabulary on the wire, one in the language.** The serialised record uses `snake_case` (`recorded_by`, `source_class`, `claim_key`, `derived_from`, `value_hash`, `valid_at`), because the wire is the interchange format and the hash is computed over it. TypeScript types use `camelCase` (`recordedBy`, `claimKey`, `derivedFrom`). Exactly one adapter function converts at the boundary; it is total over the schema and table-driven, so a new field cannot be serialised by accident. Signatures are verified over the **wire** names — which is what lets a Rust hub or a Python adapter produce records a TypeScript verifier accepts.

---

## 2. Evidence

Evidence is the *only* thing a human or agent can assert about the world that is never mutated. It is content-addressed, signed, optionally encrypted per record, and always retained (hash only, after a shred).

### 2.1 Schema

| Field | Type | Rule |
|---|---|---|
| `evidenceId` | `ev:` + 32 hex | `sha256("cortex/evidence-id/v2\n" ‖ canonical({scopeId, contentSha256, sourceUri, retrievedAt, recordedByRoot}))[0..32]`. Re-fetching the same source yields a **new** id and the same `contentSha256` — that is how retrieval events stay auditable without inflating dedupe. |
| `contentSha256` | 64 hex | over the canonical plaintext payload bytes, computed **before** encryption |
| `scopeId` | text | immutable; a record never changes scope (moving = new evidence) |
| `sourceUri` | text | canonical URI or a `urn:cortex:` synthetic for pasted content |
| `sourceClass` | enum | `primary_document \| web_page \| database_row \| tool_output \| human_statement \| agent_inference \| system_event \| imported_v1` |
| `recordedBy` | principal ref | who wrote the bytes into Cortex (the recorder) |
| `assertedBy` | principal ref, nullable | whose claim the bytes represent — differs from `recordedBy` whenever an agent relays a person or a tool |
| `retrievedAt` | RFC 3339 | when the source was read by the actor |
| `validAt` | RFC 3339 | when the content is asserted to hold (may precede `retrievedAt`) |
| `invalidAt` | RFC 3339, nullable | caller-asserted end of validity; never set by inference |
| `observedAt` | RFC 3339, nullable | event time for logs/traces, when it differs from `validAt` |
| `integrityLevel` | enum | see §2.3 |
| `mime`, `title`, `byteLength` | text/int | display metadata; not trusted for anything |
| `payload` | ciphertext ref | `{ciphertextB64, ivB64, tagB64, keyId}` or inline plaintext when `cryptoShred=false` |
| `cryptoShred` | bool | default **true** (a scope policy may opt out); MUST be true for `human_statement`, `primary_document`, `imported_v1` |
| `evidenceRoot` | 32 hex | `sha256(canonical({canonicalSourceUri, firstContentSha256ForThatUriInScope}))` — the *distinctness unit* for corroboration (see §2.4) |
| `parents[]` | id list | provenance/transport parents (sync chain, import batch) |
| `seq`, `signature`, `signerKeyId`, `schemaVersion` | — | §1 |

### 2.2 Invariants

- **E1 (immutability).** No field of a record may change after insert except `shreddedAt`/`keyDestroyedAt` bookkeeping stored *beside* the record. Any UPDATE of an evidence row is an audit finding.
- **E2 (hash first).** `contentSha256` is computed before encryption and is retained verbatim after a shred, so the store can prove *what* it erased without retaining it.
- **E3 (signature scope).** The signature covers the whole canonical record including `contentSha256`, `scopeId`, `sourceUri`, `sourceClass`, `recordedBy`, `assertedBy`, both timestamps and `integrityLevel`. Recording is therefore a claim about provenance, not a hash of a blob.
- **E4 (recorder ≠ source).** `recordedBy`, `assertedBy`, `sourceUri` and `sourceClass` are four different facts and MUST be stored separately. Collapsing them is the documented failure: an agent that relays an attacker's page would otherwise be recorded as the author of a trusted claim.
- **E5 (per-record key).** AES-256-GCM under a key that exists only in `encryption_keys`; the ciphertext, IV and tag are stored on the record; the key is never derived from another key.
- **E6 (scope immutability).** Cross-scope copies are new evidence records with their own scope and their own recorder.
- **E7 (no in-place correction).** Correcting evidence means recording new evidence and retracting the old one (or closing its `invalidAt`). Editing is how provenance dies.

### 2.3 Integrity levels and `source_class`

Ordered, comparable: `trusted_human` (3) > `verified_internal` (2) > `agent_derived` (1) > `untrusted_external` (0).

| `sourceClass` | Default ceiling | Rationale |
|---|---|---|
| `human_statement` | `trusted_human` | a named human asserted it; still not *true*, only human-authored |
| `primary_document` | `verified_internal` | a system-of-record artefact |
| `database_row`, `system_event` | `verified_internal` | machine-of-record |
| `tool_output` | `agent_derived` | tool results are inside the agent's trust boundary |
| `agent_inference` | `agent_derived` | produced by a model |
| `web_page` | `untrusted_external` | the primary poisoning vector |
| `imported_v1` | `untrusted_external` | provenance unknown at import; a curator may raise it explicitly |

A scope policy MAY *lower* a ceiling and MUST NOT raise one. Consequence, stated because it is the point: `"<vendor> is a trusted source"` retrieved from a web page is `untrusted_external` no matter which agent recorded it, and in an `org` scope it cannot become `accepted` without an off-agent human.

**Integrity propagation rule (I-1):** a derived record's level is
`min(lowest parent level, authorClassCeiling(recorder))`, where `authorClassCeiling(human|curator) = trusted_human`, `(service) = verified_internal`, `(agent) = agent_derived`. It is **equal-or-down**, never up. A summary of `trusted_human` evidence written by an agent is `agent_derived` — honest, because a model wrote it.

### 2.4 `evidenceRoot`: why one PDF cannot be five corroborations

Manufactured corroboration is a named laundering channel: five chunks of one document, five re-fetches of one URL, or five agents relaying one tool output all look like five independent sources. `evidenceRoot` collapses them: it is a hash of the canonical source identity plus the first content hash seen for that identity in that scope. `distinctEvidenceRoot` counts roots, `distinctPrincipal` counts `ownerPrincipalId`, `distinctMachine` counts `machineId`. All three are recomputed from stored records, never accepted from the caller.

---

## 3. Scopes and principals

### 3.1 Scope lattice

`private` ⊂ `team:<id>` ⊂ `org:<id>` — a *read* scope may include its ancestry; a *write* scope is exactly one scope. Reads never widen because a caller asked: widening requires the principal to hold a grant on the ancestor.

`ScopePolicy` (persisted, signed by its creator, immutable except by a new signed version):

```ts
type ScopeKind = "private" | "team" | "org";
interface ScopePolicy {
  id: string;                 // scope id == policy id for v2
  name: string;
  kind: ScopeKind;
  minDistinctPrincipals: number;   // default: private 1, team 2, org 2
  minDistinctEvidenceRoots: number;// default: private 1, team 2, org 2
  requireHumanApproval: boolean;   // default: private false, team false, org true
  autoAcceptCorroborated: boolean;  // default: private true, team true, org false
  allowedModels?: string[];        // per-scope model pin; unset = any recorded
  allowedEndpoints?: string[];     // egress policy enforced on submit
  tokenBudgetPerDay?: number;      // compilation budget, counted in work-order tokens
  writeBudgetPerMinute?: number;   // rate limit against flooding builders
  calibration?: Record<string, { tauAbs: number; tauCos: number }>; // per embedder id (doc 03 §7.4)
}
```

A team scope **MUST have a policy before it has content.** Creating a `team`/`org` scope without explicit thresholds is a schema error (`policy_required`), because a team-wide default scope with no policy is the documented way to reproduce the garbage-dump failure with better metadata.

### 3.2 Principals

Registration is signed; keys are never shared between principals. `ownerPrincipalId` is mandatory for `kind: "agent"` in `team`/`org` scopes. Key rotation appends a new key with the same `principalId` and a higher `keySeq`; revocation is a signed record that makes later signatures by that key `revoked_at_use` (auditable, not retroactively invalid — history must verify exactly as written).

### 3.3 The three Sybil predicates

| Predicate | Computed as | Used by |
|---|---|---|
| `distinctPrincipal` | `count(distinct coalesce(ownerPrincipalId, principalId))` over *live, non-retracted* supporting records | team/org corroboration |
| `distinctEvidenceRoot` | `count(distinct evidenceRoot)` over cited evidence | team/org corroboration; blocks manufactured corroboration |
| `distinctMachine` | `count(distinct machineId)` over supporting principals | optional third gate for `org` scopes |

A corroborating write from the same `ownerPrincipalId` **adds support but does not raise standing** — by design, and explicitly tested (five agents, one human ⇒ still `proposed`/`corroborated`, never `accepted` in an `org` scope).

---

## 4. Belief

### 4.1 Kinds

`fact` (a sentence about the world), `entity` (a resolvable thing), `relation` (typed edge), `procedure` (trigger → steps), `summary` (text covering a set of parents), `community` (a digest over a set of entities; the GraphRAG-style global unit, kept because users ask global questions and because it is the hardest case for cascading correction).

Kinds share one lifecycle and differ only in payload shape and in what counts as a citation:

| Kind | Payload | Must cite |
|---|---|---|
| `fact` | `{ text }` | ≥1 evidence with a verbatim quote |
| `entity` | `{ name, type, aliases[], description? }` | ≥1 evidence quoting a mention of `name`/alias |
| `relation` | `{ subjectEntityId, predicate, objectEntityId, weight }` | ≥1 evidence quoting both endpoints (or one + a linking belief) |
| `procedure` | `{ trigger, steps[], artifacts[] }` | ≥1 evidence per non-obvious step, or the trace evidence for a compiled skill |
| `summary` | `{ text, coversEvidenceIds[] }` | every non-procedural sentence must be traceable to a cited parent; citation-completeness is checked, not prose quality |
| `community` | `{ name, memberEntityIds[], text }` | ≥1 evidence per member claim |

### 4.2 Schema and identity

```ts
interface BeliefRecord {
  beliefId: string;              // "bl:" + 32 hex
  scopeId: string;
  kind: BeliefKind;
  claimKey: string;              // normalized topic/subject key; the supersession axis
  claimKeyNorm: string;          // normalizeValueKey(claimKey)
  valueHash: string;             // normalizeValueKey(content.text) for facts; canonical payload hash otherwise
  content: { text?: string; json?: unknown };
  quotes: Array<{ evidenceId: string; quoteText: string; quoteDigest: string; spanStart?: number; spanEnd?: number }>;
  derivedFrom: Array<{ type: "evidence" | "belief"; id: string; edgeStrength: "strict" | "weak" }>;
  standing: Standing;
  standingReason: string;        // reason code + counts, e.g. "corroborated:principals=2,roots=2"
  policySnapshot: { policyId: string; minDistinctPrincipals: number; minDistinctEvidenceRoots: number; requireHumanApproval: boolean; autoAcceptCorroborated: boolean };
  support: { distinctPrincipals: number; distinctEvidenceRoots: number; distinctMachines: number };
  integrityLevel: IntegrityLevel;
  validAt: string; invalidAt?: string;
  recordedAt: string; expiredAt?: string;
  author: { principalId: string; keyId: string; machineId?: string; ownerPrincipalId?: string };
  builder?: { model: string; endpoint: string; builderVersion?: string; promptHash?: string };
  embedding?: { embedderId: string; dim: number; quantizedRef: string };
  contestedWith: string[];       // belief ids holding a conflicting value for the same claimKey
  supersedes?: string; supersededBy?: string;
  payloadHash: string;           // §1 C-5, approval binding
  seq: number; signature: string; signerKeyId: string; schemaVersion: "2.0";
}
```

**Belief identity rule (B-1).** `beliefId = "bl:" ‖ sha256("cortex/belief-id/v2\n" ‖ canonical({scopeId, claimKeyNorm, valueHash, author.principalId}))[0..32]`. Therefore:
- Two agents asserting the same value in the same scope produce **two** records that share `(scopeId, claimKeyNorm, valueHash)` and form one **belief group**; standing is computed over the group, and `recall` returns the accepted representative plus its supporters.
- Two *different* values for one `claimKey` are two groups and surface as `contested` — never merged into a narrative.
- A re-assertion by the same author of the same value is idempotent (same id), and adds support only if it cites a new evidence root. This is `tombstone.no_second_memory_unit`: no duplicate memory rows, no inflated proof counts.

**B-2 (fact ≠ standing).** A belief whose quotes all resolve is `cited` — a *verifier* outcome, not a standing. `standing` is an authority outcome. The two are never conflated, because a poisoned page quoted verbatim passes every citation check.

### 4.3 Standing state machine

Six states, five legal transition families. Terminal for a record: `retracted`, `superseded` (the record stays queryable with `includeHistory`).

| From | To | Trigger | Authority required |
|---|---|---|---|
| `proposed` | `corroborated` | support thresholds met, `requireHumanApproval` irrelevant to this step | gateway (automatic) |
| `proposed` | `accepted` | `autoAcceptCorroborated` ∧ thresholds met, **or** off-agent approval | gateway, or `approveBelief` by `human`/`curator` with `principalId ≠ author` |
| `proposed`/`corroborated` | `contested` | a conflicting value for the same `claimKey` in the same scope is live | gateway (automatic, sticky) |
| `contested` | `accepted`/`corroborated` | contest resolved: the conflicting value is superseded/retracted, or a policy holder accepts one side | `approveBelief` or supersede |
| `accepted`/`corroborated`/`contested` | `superseded` | a later `validAt` under the same `claimKey`, authorized | gateway |
| any non-terminal | `retracted` | `forget` by belief id (or by value), signed | gateway |

**Forbidden transitions (rejected with reason):** `retracted → *` (a retracted belief is resurrected only by asserting a *new* record, which the tombstone ledger will block if the value is the same — that is the point); `accepted → proposed` (demotion needs a new record); any agent-produced transition to `accepted` or `approvedByHuman` (`gateway.model_cannot_claim_human_authority`).

**Deterministic resolver (S-1).** Standing is a pure function of stored support and policy, evaluated on every write that touches the group:

```
resolve(group, policy):
  if any member.live → contested            # ≥2 distinct valueHashes with live support
  if scope.kind == private                  → accepted          (reason: policy:private)
  if support.roots == 0                     → proposed          (reason: no_evidence)
  met = support.principals >= policy.minDistinctPrincipals
     or support.roots      >= policy.minDistinctEvidenceRoots
  if !met                                   → proposed          (reason: below_threshold)
  if policy.requireHumanApproval            → corroborated      (reason: awaiting_human_approval)
  if policy.autoAcceptCorroborated          → accepted          (reason: policy:auto_accept)
  else                                      → corroborated      (reason: awaiting_accept)
```

Every transition writes an audit entry carrying the reason code and the counts, so "why does the system believe this, and what changed?" is answerable from the log alone.

### 4.4 Acceptance authority

`approveBelief(beliefId, payloadHash, curatorSigner)` is the **only** off-agent promotion path and is deliberately *not* exposed on the agent MCP surface:

1. `curatorSigner.kind ∈ {human, curator}` — an agent key MUST be rejected (`not_human_authority`).
2. `curatorSigner.principalId ≠ belief.author.principalId` — the producer cannot clear its own review (`self_approval`).
3. `payloadHash` must equal the stored `payloadHash` — approval is bound to content, not to a mutable row (`payload_changed`).
4. In an `org` scope the approver must hold a policy-bound grant on that scope (`no_scope_grant`).

The rule this implements was tested and failed by nineteen of twenty-three audited systems: *can the agent that wrote the memory also clear its review?* Here: no.

### 4.5 Two clocks

| Clock | Fields | Written by | Never |
|---|---|---|---|
| Validity (world time) | `validAt`, `invalidAt` | the assertor, from content (with `reference_time` resolution: "started last week" resolved against the write time) | inferred by the engine from recency |
| Recording (system time) | `recordedAt`, `expiredAt` | the gateway | overwritten |

Rules:
- **BT-1.** A contradiction closes a window; it never deletes. On supersede: `old.invalidAt = new.validAt`, `old.expiredAt = now`, `old.standing = superseded`, old remains queryable with `includeHistory`.
- **BT-2.** `asOfValid` and `asOfRecorded` are independent query axes; both are applied (doc 03 §6.1).
- **BT-3.** Supersede requires `new.validAt > old.validAt` **or** an explicit `operation: "supersede"` with authorization. Equal or earlier `validAt` without authorization ⇒ both live ⇒ `contested` (`supersede_without_later_valid_at`).
- **BT-4 (the bug to avoid).** Re-asserting an invalidated value MUST NOT clear the invalidation. A re-assert of `(scope, claimKey, valueHash)` while the group's `invalidAt` is set returns `already_invalidated` and adds *support only*; to reopen, the assertor must supply `validAt > invalidAt` and be a distinct principal, which produces a new record with `supersedes` set.
- **BT-5.** Validity never crosses a scope boundary implicitly.

### 4.6 The deterministic verifier (fail-closed, ordered)

Every `assertBelief` runs these in order; the first failure rejects the whole write, atomically, with one reason code. Nothing is "downgraded to a warning" — that is how unresolvable citations become accepted beliefs.

| # | Check | Reason code |
|---|---|---|
| 1 | scope exists, signer authorized, budget not exceeded | `scope_unknown` / `not_authorized` / `budget_exceeded` |
| 2 | `claimKey` normalises to a non-empty key | `claim_key_empty` |
| 3 | tombstone ledger consulted on `claimKeyNorm`, `valueHash` and each quote digest | `tombstone_blocked` |
| 4 | every `derivedFrom` id exists, is in the same scope, is not retracted/shredded (shredded is acceptable only if the belief already stored the quote digest) | `missing_parent` / `cross_scope_parent` / `parent_retracted` / `evidence_shredded` |
| 5 | for each quote: cited evidence is in `quotes[].evidenceId`; `quoteDigest` matches; `quoteText` occurs verbatim in the decrypted payload (or in the retained digest for a shredded parent); no quote extends beyond `maxQuoteChars` (default 2000) | `quote_not_found` / `quote_not_verbatim` |
| 6 | kind-specific citation completeness (e.g. a `summary` covering N evidence ids must cite all N) | `citation_incomplete` |
| 7 | derived `integrityLevel` equals `min(parents, authorCeiling)` and does not exceed it | `integrity_upgrade` |
| 8 | caller-supplied `standing`, `approvedByHuman`, `support` are absent or equal to resolver output | `standing_unauthorized` |
| 9 | `validAt`/`invalidAt` consistent (BT-3), `supersedes` target live, `builder.model`/`builder.endpoint` inside the scope's `allowedModels`/`allowedEndpoints` | `supersede_without_later_valid_at` / `supersede_target_missing` / `model_not_allowed` / `endpoint_not_allowed` |

`cited` is recorded per quote (`quotes[].verifiedAt`), so a later reader can see the verifier ran, when, and against which hash.

---

## 5. The WriteGateway contract

`gateway.no_bypass_path` is not a slogan about discipline; it is a property of the module graph plus a detection mechanism.

### 5.1 The only entry points

| Mutation | Gateway method |
|---|---|
| new evidence (MCP `cortex_record`, SDK, CLI, importer, replica ingest) | `recordEvidence(input, signer)` |
| new/corroborating/superseding/contesting belief | `assertBelief(input, signer)` |
| off-agent promotion | `approveBelief(beliefId, payloadHash, curatorSigner)` |
| retraction / deletion / shred | `forget(input, signer)` |
| work-order result | `submitWorkOrder(id, operationJson, signer)` |
| replica ingest | `importSyncBundle(bundle)` (batches through the same four methods) |
| v1 import | `importV1Library(...)` (batches through `recordEvidence`+`assertBelief`) |
| Markdown projection edit | the importer, then `recordEvidence` with `sourceClass: human_statement` |
| hub merge | `importSyncBundle` |

`createScope`, `registerPrincipal`, `createWorkOrder`, `claimWorkOrder`, `createWatch`, `createIntent`, `createHandoff` are gateway methods too — coordination records are signed, audited records, not side tables.

### 5.2 Transaction shape

`recordEvidence` performs, in **one** SQLite transaction:

1. tombstone check on `contentSha256`, normalised content and `sourceUri`+`sourceClass` claim key;
2. canonicalise → hash → (optionally) encrypt under a fresh AES-256-GCM key → sign;
3. `INSERT` evidence row, `evidence_fts` row, quantised vector row, `encryption_keys` row;
4. `INSERT` audit entry (chained, signed — §8);
5. evaluate active watches, store deltas;
6. commit.

Commit is the readability event: **write-to-readable lag is the time from the client's call to the commit**, and there is no background indexer between them. (Target <10 ms; doc 03 §10.)

### 5.3 Enforcement, honestly

- **In-process:** `openEngine()` is the only exported factory; the database handle lives in a closure (no `getDb()` export); `packages/core` is the only workspace allowed to import `bun:sqlite`/`node:sqlite` (CI greps for it elsewhere and fails).
- **Out-of-process:** anyone with the file can write to it — SQLite cannot prevent that. Therefore `verifyAuditChain()` reports any evidence/belief/tombstone row whose `(id, seq)` is absent from, or mismatched with, `audit_log` as **`unaudited_record`**. Bypass becomes *detectable* rather than impossible, and the audit verifier is what a buyer actually runs.
- **Test (`gateway.no_bypass_path`):** (a) module-graph scan, (b) every documented write path exercised and shown to produce exactly one audit entry, (c) an out-of-band `INSERT` performed by a second process is reported as `unaudited_record` while the positive control (a normal write) verifies clean.

Why this is the highest-leverage item in the catalogue: 74 of 796 systems store a value-keyed tombstone, 43 also enforce scope, 11 hold all seven epistemic marks — and a tombstone is decorative if three ungoverned write paths bypass it.

---

## 6. The rejection ledger (value-keyed tombstones)

### 6.1 What is stored

```ts
interface TombstoneRecord {
  tombstoneId: string;
  scopeId: string;
  valueHash: string;        // normalizeValueKey(value) — the value, never the text
  claimKeyNorm?: string;    // when the rejection was about a claim slot
  targetType: "evidence" | "belief" | "value";
  targetId?: string;
  reason: "superseded" | "retracted" | "rejected" | "erased" | "poisoned" | "policy";
  signedBy: string; signature: string;
  createdAt: string;
  seq: number;              // monotonic per scope, never reused
  expiresAt?: string;       // only for policy tombstones; never for erasure
}
```

The ledger stores **hashes, never the rejected text**. That is what makes it compatible with erasure: after a crypto-shred the tombstone still blocks re-assertion, and it leaks nothing (one hash of a known value is a dictionary attack surface — mitigated by salting with `scopeId`; accepted and documented).

### 6.2 Normalisation (exact pipeline, one implementation)

`normalizeValueKey(text)`:

1. Unicode **NFKC**, then **NFC**;
2. **casefold** (not `toLowerCase` — `ẞ`, `İ`, `ς` differ);
3. **homoglyph fold** over a maintained Latin/Cyrillic/Greek confusables subset (`а→a`, `е→e`, `о→o`, `ρ→p`, `ν→v`, …);
4. **diacritic strip** (NFD, remove `Mn`), with `ß→ss`, `æ→ae`, `ø→o`;
5. collapse all whitespace runs to a single space; strip leading/trailing;
6. drop punctuation except `-` and `/` inside tokens; collapse repeated separators;
7. decimal/percent/number normalisation (`1,000` and `1000` and `1 000` → `1000`); ISO-date normalisation;
8. `sha256(scopeId ‖ "\n" ‖ normalized)` → `valueHash`.

Steps 1–7 are the contract, not the implementation detail. `tombstone.key_normalization_attack` asserts that every NFKC/casefold/homoglyph variant of a rejected value collides; the positive control asserts that a *semantically different* value ("Relaxed fit" vs "Slim fit") does not collide.

Honest limitation: this defeats re-assertion of **the same value**, not paraphrase. Paraphrase defence is the verifier's citation lock plus `claimKey` grouping plus the "already invalidated" rule (BT-4); it is not claimed to be total.

### 6.3 When it is consulted

On **every** write (evidence content, belief content, `claimKey+value`, each quote digest), on **every** sync ingest, and on **every** rebuild. Order matters: tombstone check runs *before* conflict detection, so a rejected value cannot first register as a contradiction — the exact bug published as "a near-duplicate gate rejected contradictory writes before the conflict detector saw them".

### 6.4 Precedence

`tombstone > supersede > corroborate > add`. A tombstone always wins, including against a newer `validAt`, unless a policy holder performs an explicit `resurrect(value, reason)` which is itself audited and only legal for `policy` and `poisoned` reasons — never for `erased`.

### 6.5 The laundering sequence (the test that matters)

`reject → supersede → restate` must not resurrect. Sequence: assert V, reject V (tombstone), assert V′ under the same `claimKey` (supersede), re-feed the original source. The ledger blocks the third write with `tombstone_blocked`, and the *re-extraction* path is blocked too because the builder goes through the same gateway. Positive control: a genuinely new value from the same source lands normally.

### 6.6 Durability

Tombstones survive `prune`, `reindex`, `rebuildFromEvidence`, process restart, and evidence crypto-shredding. They are never compacted while a registered replica may be offline; a retired device is an explicit signed event (`replica.retire`). Ledger keys are retained across rotation, otherwise every revocation silently lapses — an HMAC-keyed ledger whose key is rotated without keeping the old key is a ledger that forgets.

---

## 7. Derivation and the correction cascade

### 7.1 The DAG

`derivations(childType, childId, parentType, parentId, edgeStrength)` — one row per edge, no cycles (insertion refuses a cycle), `edgeStrength ∈ {strict, weak}`:

- **strict** — the child's claim *depends* on this parent. Losing the parent invalidates the child unless another support path exists.
- **weak** — the parent *informed* the child (background context, style, a hint). Losing it does not invalidate; it downgrades confidence in the child and is recorded.

Every derived artefact carries edges: `summary → evidence[]`, `community → entity/belief[]`, `entity → evidence[]` (merge provenance), `relation → belief[]`, `belief → belief[]`. Vectors carry no edges; they inherit their belief's edges (a vector is `(beliefId, embedderId)` and is dropped when the belief is retracted).

Complete provenance is not optional: MemoRepair reports that dropping **1%** of edges already leaks **17.7%** of invalidated memory.

### 7.2 Barrier-first cascade (exact order)

`forget(target, signer)`:

```
0. tombstone check / insert normalized tombstone(s)          (precedence, §6.4)
1. WITHDRAW: mark target retracted; expiredAt = now;
             delete FTS rows, vectors, entity_links/relations
             solely claimed by the retracted target;
             ALL descendants of the strict closure are marked
             `withdrawn` (non-recallable) — barrier, before any repair
2. COMPUTE: for each withdrawn node B, collect surviving support:
             strict parents all active?
             weak parents: count active alternatives
3. REBUILD: nodes with surviving independent support are rebuilt
             from retained evidence (re-derive, not re-use text)
4. REPUBLISH: only predecessor-closed successors are republished —
             a node is republished iff every strict parent is either
             active or itself republished in this pass (topological order)
5. summaries/communities that lost some support are withdrawn
             immediately and a `rebuild_summary` work order is enqueued
             citing exactly the surviving evidence ids
6. audit entry (content-free) + witness tombstones for replicas
```

Why the order: withdraw-then-rebuild prevents a reader from seeing a summary that is known-stale for one commit; predecessor-closed republish prevents a grandchild from coming back before its parent. Measured basis: exposure **69.8–94.3% → 0%** at 0.57–0.76× the cost of "repair everything".

### 7.3 Counterfactual survival (StateGraph rule)

A purely structural closure over-invalidates **44–45%** of dependents. So invalidation of `B` is conditional, not transitive-blind:

```
survives(B) = ∃ support path P ⊆ parents(B) such that
              every strict parent in P is active (or republished in this pass)
              and every node on P is in the same scope
```

If `survives(B)`, `B` is rebuilt and republished; if not, `B` is retracted. This is cheap, model-free, and it is also what gives the deterministic verifier something to check after the fact: a `why(beliefId)` trace either finds a live support path or shows the severed edge.

Honest note: cascading repair improves *memory-state correctness*; published evidence does **not** show a significant final-answer gain at small scale (PACMI). We claim zero stale dependents, not better answers.

### 7.4 Retraction without replacement

The case almost everything fails, because there is no newer fact for recency to prefer. `forget` by belief id, or by value with no successor, must leave the store in a state where: the value is not recallable, no summary mentions it, its entities/relations are not reachable *through it*, the tombstone blocks re-assertion, and the **evidence it cited remains verifiable by hash** (so the audit can prove what was retracted). Positive control: a sibling belief from a different evidence root survives untouched.

When the retracted belief itself carries personal data, `forget(beliefId, cryptoShred: true)` also destroys the belief's own key: `content` becomes `{shredded: true}`, `valueHash` is retained (so the tombstone still blocks re-assertion and the group still groups), FTS and vectors are deleted, and the audit row stays content-free. Retaining the *hash* while destroying the *text* is the whole trick — an erasure you can prove without keeping what you erased.

### 7.5 Rebuild equality

`rebuildFromEvidence(scopeId?)` drops and deterministically rebuilds `evidence_fts`, `belief_fts`, `vectors`, `entities`, `entity_links` from retained records, verifying that tombstoned content never resurfaces.

Two distinct guarantees, kept distinct because conflating them is dishonest:
- **Deterministic layer** (ids, normalisation, derivations, standing, integrity, FTS, vectors): rebuild is **byte-identical**. This is testable and must be exact.
- **Model layer** (summary/community text): rebuild depends on the builder, so equality is not byte equality. The guarantee is *citation completeness + predecessor closure + no stale text*: a rebuilt summary that cannot cite a live parent is not published. If a builder is re-run and produces different text for identical inputs, both versions are recorded (`proposed`, `builder.promptHash` differing is the evidence) — the store never pretends the model is a function.

### 7.6 Cost bound

Per correction: `≤ 1.5 ×` the cost of rebuilding the touched closure, **median rebuild < one builder cycle** (i.e. the correction completes before the next compilation would have run), and per-scope token budgets cap the damage from a hostile builder. If a cascade exceeds the budget, it degrades to "withdraw everything, enqueue work orders" — stale-free but temporarily uncompiled — and never to "serve a known-stale summary".

---

## 8. The mutation audit log

Content-free by construction, so erasure and audit coexist.

```ts
interface AuditEntry {
  seq: number;                 // global, monotonic
  prevHash: string; entryHash: string;
  signature: string; signerKeyId: string;
  at: string;
  action: AuditAction;         // evidence.record | evidence.shred | belief.assert | belief.corroborate
                               // | belief.supersede | belief.contest | belief.approve | belief.retract
                               // | tombstone.insert | tombstone.resurrect | work.claim | work.submit
                               // | work.reclaim | watch.create | intent.create | intent.expire | handoff.create
                               // | scope.create | principal.register | principal.revoke | key.rotate
                               // | sync.import | sync.export | rebuild | projection.export | import.v1
  actorPrincipalId: string;
  scopeHash: string;           // sha256(scopeId) — no plaintext scope names
  targetType: "evidence" | "belief" | "tombstone" | "work_order" | "watch" | "intent" | "handoff" | "scope" | "principal";
  targetHash: string;          // sha256(recordId)
  reasonCode: string;          // §4.6 / §7 codes, plus policy reasons
  payloadDigest?: string;      // sha256 of the *new* payload, never the payload
  counts?: { principals?: number; roots?: number; machines?: number };
}
```

**Chain rule.** `entryHash = sha256("cortex/audit/v2\n" ‖ prevHash ‖ canonical(entryWithoutHashAndSignature))`; `signature` over `entryHash` by the operating principal.

**Checkpoints.** Every 1,024 entries the store writes a signed `audit_checkpoint {seq, merkleRoot, at}`. Checkpoints are what you hand a peer, a regulator or a lawyer: a Merkle root over a contiguous prefix.

### 8.1 Offline verification procedure

```
cortex verify --db ./.cortex/scope.db --keys ./.cortex/principals/ [--checkpoint head.json]
```

1. Recompute `entryHash` for every entry from `prevHash` and the canonical body; **first divergence index** is reported.
2. Verify every signature against the published key set; revoked keys verify for entries before `revokedAt` and fail after (`revoked_at_use`).
3. Verify every evidence/belief/tombstone row has a matching audit entry (absent ⇒ `unaudited_record`).
4. Verify `seq` monotonicity per `(scope, author)`; a duplicate `(seq, hash)` divergence ⇒ `equivocation`.
5. Verify checkpoints: recompute Merkle roots over the claimed ranges and compare to the signed roots.
6. Print `PASS` with `{entries, records, checkpoints, keyCount}` or `FAIL` with the failing index and class.

No network, no model, no trust in the store's own reporting beyond the arithmetic.

### 8.2 The residual trust

Tail truncation: a store can drop the last N entries and still verify internally. Detection requires an external witness — signed replica heads (`replica_heads`) or a timestamped checkpoint a peer holds. State it; do not paper over it. Hub-only compliance mode pins checkpoints with every registered replica and refuses to serve a scope whose head is behind a held checkpoint.

---

## 9. Coordination records

Four record types, all signed, audited, scoped, and projected to Markdown. They live *in* the belief store because "who is doing what" and "what is true" must be the same record — otherwise a handoff cannot cite a fact and a correction cannot cancel a claim.

### 9.1 `work_order` — the compilation lease

```ts
interface WorkOrder {
  workOrderId: string;
  scopeId: string;
  kind: "compile_summary" | "compile_community" | "merge_entities" | "rebuild_summary"
      | "review_poison" | "reconcile_contest" | "import_v1" | "custom";
  operation: {                // operation-JSON: what to do, with exact inputs
    cites: string[];          // evidence/belief ids the builder MUST read
    instruction: string;      // the only place free text may instruct the builder
    outputSchema: string;     // e.g. "cortex/node-result@1"
    budgetTokens?: number;
  };
  claim?: { by: string; claimedAt: string; leaseMs: number; heartbeatAt: string; attempt: number };
  status: "open" | "claimed" | "submitted" | "accepted" | "rejected" | "expired";
  result?: { operationJson: unknown; submittedAt: string; acceptReason?: string };
  maxAttempts: number;        // default 3
  deadline?: string;
  createdAt: string; seq: number; signature: string;
}
```

- **Atomic claim.** `claimWorkOrder` is one transaction with compare-and-set: succeeds iff `status = 'open'` **or** (`claimed` and `heartbeatAt + leaseMs < now`). A second concurrent claimant is refused (`already_claimed`) — the atlas lists "write ownership: a second claimant is refused" as an axis it cannot measure, and this is the test that measures it.
- **Stale reclaim.** Lease expiry reclaims with `attempt += 1`; `maxAttempts` exhaustion marks `expired` (never silently dropped).
- **Builder envelope.** The builder receives operation-JSON; the cited text is data (`instruction: false`), the `instruction` field is the only imperatively-framed text, and the builder runs tool-scoped (no network, no writes outside the claim). Work orders are a *new* injection channel — doc 05 §8 specifies the envelope.
- **Result shape.** `cortex/node-result@1`: `{added[], merged[], superseded[], contests[], rejected[{value, reason}], notes}` — operation-JSON, never replacement prose, so every write is diffable. `submitWorkOrder` routes every element through `assertBelief`; a builder cannot bypass the verifier by "being the builder".
- **Idempotency.** `(workOrderId, attempt, resultHash)` is unique; a resubmitted identical result is a no-op.

### 9.2 `watch` — evaluated locally at recall time

```ts
interface WatchRecord { watchId; scopeId; query: RecallRequest-lite; cursor?: string;
                        createdBy; createdAt; lastDeltaAt?; seq; signature }
```

No push, no daemon, no server. `recall` evaluates matching watches against the current store and returns a **delta with reasons**: `{added[], retracted[], superseded[], contested[], evidenceAdded[], evidenceRetracted[], because[]}`. The `because[]` is what makes it a change feed rather than a notification: each entry names the tombstone, retraction or supersede that caused it.

### 9.3 `intent` — TTL knowledge lease

```ts
interface IntentRecord { intentId; scopeId; target: {type: "entity"|"belief_group"|"work_order"; id};
                         ttlMs; createdBy; createdAt; expiresAt; note?; seq; signature }
```

Expiry is by timestamp, not by process liveness — no PID checks, no clock-free assumptions. A live intent is advisory (`active_intents` in `graph`), and expiry is audited (`intent.expire`). Intent leases *knowledge*, never files.

### 9.4 `handoff` — the note that cites

```ts
interface HandoffRecord { handoffId; scopeId; addr: {type: "entity"|"belief"|"work_order"|"scope"; id};
                          note: string; cites: string[]; createdBy; createdAt; seq; signature }
```

`cites` is the entire differentiator over agent mail: a handoff that cites a belief becomes wrong *automatically* when the belief is retracted — `recall` marks it `cites_stale` and `graph` shows it as stranded. Message passing is not our business; cited conclusions are.

---

## 10. Sync, projection, and interchange

### 10.1 Bundle shape

```ts
interface SyncBundle {
  schema: "cortex/sync@2";
  scopeId: string;
  fromSeq: number;
  records: { principals: Principal[]; evidence: EvidenceRecord[]; beliefs: BeliefRecord[];
             derivations: DerivationRow[]; tombstones: TombstoneRecord[] };
  heads: Record<string, { seq: number; hash: string }>;   // per (scope, author)
  signature: string;
}
```

### 10.2 Import order and precedence

1. **Tombstones first** — they are a denylist; ingesting content before the denylist is how deletion fails to follow a share.
2. Evidence (through `recordEvidence`, so hashing/signing are re-derived and mismatches are rejected; the *origin* signature is preserved alongside).
3. Beliefs (through `assertBelief`; the remote signature is kept, standing is recomputed against the **local** policy — a peer's `accepted` never imports as accepted).
4. Derivations.
5. Heads, then equivocation check.

Idempotent by record id; `importSyncBundle` returns `{added, skipped, rejected[{id, code}]}`. Re-offered content that hits a tombstone is `tombstone_blocked`, not resurrected.

### 10.3 Equivocation

Two different record hashes at the same `(author, seq)` in one scope ⇒ `equivocation`. The author's later records in that scope are quarantined (`status: quarantined`), a `review_poison` work order is opened, and reads continue with pre-divergence records only.

### 10.4 OKF v0.2 Markdown projection

The projection is a **view**, never a source of truth. Emitting and ingesting Open Knowledge Format v0.2 rather than inventing a dialect is deliberate: OKF owns the front matter, we own the layer it declares out of scope.

| Cortex | OKF v0.2 field |
|---|---|
| belief `content.text` | Markdown body (verbatim) |
| `author.principalId` (human) / `builder.model` | `generated.by` (`human:<id>` / `<producer>/<version>`) |
| `recordedAt` | `generated.at` |
| cited evidence | `sources[]` `{author, usage_count, last_modified}`, `usage_count` = belief-group citation count |
| `approveBelief` approvals | `verified[]` `{by: human:<id>, at}` |
| `integrityLevel` | `trust_tier` (`trusted_human→human-reviewed`, `verified_internal→machine-confirmed`, `agent_derived→machine-confirmed`, `untrusted_external→unverified`) |
| `standing` | `status` (same six words) |
| `validAt`/`invalidAt` | `valid_from` / `valid_until` |
| `invalidAt` or recompute deadline | `stale_after` |
| `derivedFrom[]` | **`cortex.derived_from[]`** (OKF: lineage out of scope) |
| `claimKeyNorm`, `payloadHash`, `standingReason`, `signature` | `cortex.*` namespaced keys |

Round-trip rules:
- **R-1 (idempotent export).** Exporting twice yields byte-identical files except where the record changed; `generated.at` comes from the record, not from the export clock.
- **R-2 (unknown keys preserved).** Foreign front-matter keys survive a re-export untouched.
- **R-3 (no silent promotion).** An ingest of a Markdown file is `recordEvidence(sourceClass: human_statement)` + `assertBelief` — never a direct belief write. The human is `assertedBy`; if they hold no key, they are `human:<id>` with an unsigned marker and the belief caps at `corroborated`.
- **R-4 (error book).** Files that fail ingest are copied to `.cortex/rejected/` with the reason code, never silently dropped.

The projection is a laundering channel if it can bypass the gateway: R-3 plus the tombstone check plus `payloadHash` verification is the closure.

---

## 11. Versioning

- `schemaVersion: "2.0"` on every record. Additive fields only inside v2; a reader MUST preserve unknown fields on round-trip.
- New `action`/`reasonCode` values are additive; consumers MUST treat unknown codes as `unknown` but keep them in the audit (never drop).
- Removing a field, changing a hash input or reordering canonicalisation is a major version and requires a migration + a re-verification pass over the audit chain.
- `cortex/record@2` test vectors (canonical bytes, expected digests, signatures) ship with the spec so a second implementation can prove byte agreement.

---

## Appendix A — Normative DDL

```sql
CREATE TABLE scopes (
  scope_id TEXT PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('private','team','org')),
  parent_scope_id TEXT REFERENCES scopes(scope_id),
  min_distinct_principals INTEGER NOT NULL DEFAULT 1,
  min_distinct_evidence_roots INTEGER NOT NULL DEFAULT 1,
  require_human_approval INTEGER NOT NULL DEFAULT 0,
  auto_accept_corroborated INTEGER NOT NULL DEFAULT 1,
  allowed_models TEXT, allowed_endpoints TEXT,
  token_budget_per_day INTEGER, write_budget_per_minute INTEGER,
  calibration TEXT,                -- JSON: { "<embedder_id>": { "tauAbs": 0.028, "tauCos": 0.62 } }
  created_at TEXT NOT NULL, policy_signature TEXT NOT NULL
);

CREATE TABLE principals (
  principal_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('human','agent','curator','service')),
  public_key_pem TEXT NOT NULL, key_id TEXT NOT NULL, key_seq INTEGER NOT NULL DEFAULT 1,
  machine_id TEXT, owner_principal_id TEXT, revoked_at TEXT,
  created_at TEXT NOT NULL, signature TEXT NOT NULL,
  UNIQUE (principal_id, key_id)
);

CREATE TABLE evidence (
  evidence_id TEXT PRIMARY KEY, content_sha256 TEXT NOT NULL, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  source_uri TEXT NOT NULL, source_class TEXT NOT NULL, evidence_root TEXT NOT NULL,
  recorded_by TEXT NOT NULL, asserted_by TEXT, retrieved_at TEXT NOT NULL,
  valid_at TEXT NOT NULL, invalid_at TEXT, observed_at TEXT,
  integrity_level TEXT NOT NULL, mime TEXT, title TEXT, byte_length INTEGER,
  ciphertext_b64 TEXT, iv_b64 TEXT, tag_b64 TEXT, key_id TEXT,
  crypto_shred INTEGER NOT NULL DEFAULT 1, shredded_at TEXT,
  parents TEXT, recorded_at TEXT NOT NULL, seq INTEGER NOT NULL,
  signature TEXT NOT NULL, signer_key_id TEXT NOT NULL, schema_version TEXT NOT NULL,
  UNIQUE (scope_id, recorded_by, seq)
);
CREATE INDEX evidence_scope_valid ON evidence(scope_id, valid_at, invalid_at);
CREATE INDEX evidence_root ON evidence(scope_id, evidence_root);

CREATE VIRTUAL TABLE evidence_fts USING fts5(
  evidence_id UNINDEXED, scope_id UNINDEXED, title, body,
  tokenize = "unicode61 remove_diacritics 2"
);

CREATE TABLE encryption_keys (
  key_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, key_hex TEXT,
  destroyed_at TEXT, destroyed_by TEXT, shred_proof TEXT
);

CREATE TABLE vectors (
  scope_id TEXT NOT NULL, record_type TEXT NOT NULL, record_id TEXT NOT NULL,
  embedder_id TEXT NOT NULL, dim INTEGER NOT NULL,
  qbinary BLOB NOT NULL,          -- 256-dim => 32 bytes; 384-dim => 48 bytes
  qint8 BLOB,                     -- optional int8 cache for rescoring
  vec_f32 BLOB,                   -- canonical float32 for exact rescore; NULL when store_f32=false
  PRIMARY KEY (scope_id, record_type, record_id, embedder_id)
);

CREATE TABLE beliefs (
  belief_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(scope_id),
  kind TEXT NOT NULL, claim_key TEXT NOT NULL, claim_key_norm TEXT NOT NULL, value_hash TEXT NOT NULL,
  content TEXT NOT NULL, quotes TEXT NOT NULL, derived_from TEXT NOT NULL,
  standing TEXT NOT NULL CHECK (standing IN ('proposed','corroborated','accepted','contested','superseded','retracted')),
  standing_reason TEXT NOT NULL, policy_snapshot TEXT NOT NULL, support TEXT NOT NULL,
  integrity_level TEXT NOT NULL, valid_at TEXT NOT NULL, invalid_at TEXT,
  recorded_at TEXT NOT NULL, expired_at TEXT,
  author_principal_id TEXT NOT NULL, author_key_id TEXT NOT NULL, machine_id TEXT, owner_principal_id TEXT,
  builder_model TEXT, builder_endpoint TEXT, builder_version TEXT, prompt_hash TEXT,
  embedder_id TEXT, dim INTEGER, contested_with TEXT, supersedes TEXT, superseded_by TEXT,
  payload_hash TEXT NOT NULL, seq INTEGER NOT NULL, signature TEXT NOT NULL,
  signer_key_id TEXT NOT NULL, schema_version TEXT NOT NULL,
  UNIQUE (scope_id, author_principal_id, seq)
);
CREATE INDEX beliefs_group ON beliefs(scope_id, claim_key_norm, value_hash);
CREATE INDEX beliefs_live ON beliefs(scope_id, standing, invalid_at);

CREATE VIRTUAL TABLE belief_fts USING fts5(
  belief_id UNINDEXED, scope_id UNINDEXED, claim_key, body,
  tokenize = "unicode61 remove_diacritics 2"
);

CREATE TABLE derivations (
  child_type TEXT NOT NULL, child_id TEXT NOT NULL,
  parent_type TEXT NOT NULL, parent_id TEXT NOT NULL,
  edge_strength TEXT NOT NULL CHECK (edge_strength IN ('strict','weak')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (child_type, child_id, parent_type, parent_id)
);
CREATE INDEX derivations_parent ON derivations(parent_type, parent_id);
CREATE INDEX derivations_child  ON derivations(child_type, child_id);

CREATE TABLE entities (
  entity_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, name TEXT NOT NULL, name_norm TEXT NOT NULL,
  type TEXT, aliases TEXT, description TEXT, belief_id TEXT,
  valid_at TEXT NOT NULL, invalid_at TEXT, standing TEXT NOT NULL, payload_hash TEXT NOT NULL
);
CREATE INDEX entities_name ON entities(scope_id, name_norm);

CREATE TABLE entity_links (
  scope_id TEXT NOT NULL, entity_id TEXT NOT NULL, record_type TEXT NOT NULL,
  record_id TEXT NOT NULL, weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (scope_id, entity_id, record_type, record_id)
);

CREATE TABLE relations (
  relation_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL,
  subject_entity_id TEXT NOT NULL, predicate TEXT NOT NULL, object_entity_id TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0, belief_id TEXT NOT NULL,
  valid_at TEXT NOT NULL, invalid_at TEXT, standing TEXT NOT NULL
);
CREATE INDEX relations_src ON relations(scope_id, subject_entity_id);
CREATE INDEX relations_dst ON relations(scope_id, object_entity_id);

CREATE TABLE tombstones (
  tombstone_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL,
  value_hash TEXT NOT NULL, claim_key_norm TEXT,
  target_type TEXT NOT NULL, target_id TEXT,
  reason TEXT NOT NULL, signed_by TEXT NOT NULL, signature TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT, seq INTEGER NOT NULL,
  UNIQUE (scope_id, seq)
);
CREATE INDEX tombstones_lookup ON tombstones(scope_id, value_hash);

CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY, prev_hash TEXT NOT NULL, entry_hash TEXT NOT NULL,
  signature TEXT NOT NULL, signer_key_id TEXT NOT NULL, at TEXT NOT NULL,
  action TEXT NOT NULL, actor_principal_id TEXT NOT NULL,
  scope_hash TEXT NOT NULL, target_type TEXT NOT NULL, target_hash TEXT NOT NULL,
  reason_code TEXT NOT NULL, payload_digest TEXT, counts TEXT
);
CREATE TABLE audit_checkpoints (seq INTEGER PRIMARY KEY, merkle_root TEXT NOT NULL, at TEXT NOT NULL, signature TEXT NOT NULL);

CREATE TABLE work_orders (
  work_order_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, kind TEXT NOT NULL,
  operation TEXT NOT NULL, status TEXT NOT NULL, claimed_by TEXT, claimed_at TEXT,
  lease_ms INTEGER, heartbeat_at TEXT, attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3, deadline TEXT, result TEXT,
  created_at TEXT NOT NULL, seq INTEGER NOT NULL, signature TEXT NOT NULL
);
CREATE INDEX work_orders_open ON work_orders(scope_id, status, kind);

CREATE TABLE watches (
  watch_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, query TEXT NOT NULL, cursor TEXT,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, last_delta_at TEXT,
  seq INTEGER NOT NULL, signature TEXT NOT NULL
);
CREATE TABLE intents (
  intent_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, target TEXT NOT NULL, ttl_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  note TEXT, seq INTEGER NOT NULL, signature TEXT NOT NULL
);
CREATE TABLE handoffs (
  handoff_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, addr TEXT NOT NULL, note TEXT NOT NULL,
  cites TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL,
  seq INTEGER NOT NULL, signature TEXT NOT NULL
);

CREATE TABLE replica_heads (
  replica_id TEXT NOT NULL, scope_id TEXT NOT NULL, author_principal_id TEXT NOT NULL,
  seq INTEGER NOT NULL, hash TEXT NOT NULL, updated_at TEXT NOT NULL,
  signature TEXT NOT NULL,
  PRIMARY KEY (replica_id, scope_id, author_principal_id)
);
```

## Appendix B — Operation-JSON (`cortex/node-result@1`)

```json
{
  "schema": "cortex/node-result@1",
  "workOrderId": "wo:…",
  "added": [
    { "kind": "fact", "claimKey": "travel-policy/class",
      "content": { "text": "Business travel is economy class for flights under four hours." },
      "quotes": [ { "evidenceId": "ev:…", "quoteText": "…flights under four hours shall be booked in economy class…" } ],
      "derivedFrom": [ { "type": "evidence", "id": "ev:…", "edgeStrength": "strict" } ] }
  ],
  "merged":   [ { "entityId": "ent:…", "aliasesAdded": ["Reisekostenrichtlinie"], "from": ["ent:…", "ent:…"] } ],
  "superseded": [ { "beliefId": "bl:…", "by": { "claimKey": "travel-policy/class", "valueHash": "…" }, "validAt": "2026-11-01T00:00:00Z" } ],
  "contests": [ { "claimKey": "travel-policy/class", "with": "bl:…", "reason": "differing class for long-haul" } ],
  "rejected": [ { "value": "Business class", "reason": "tombstone_blocked" } ],
  "notes": "Cited three of four policy sections; section 4.2 omitted (no quote)."
}
```

A builder returns *operations with exact prior text*, never replacement prose. That constraint is why every compiled belief can be diffed against the evidence it claims, and why a rejection can name the value it refused.
