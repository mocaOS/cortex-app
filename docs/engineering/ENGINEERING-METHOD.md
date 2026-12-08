# Cortex Engineering Method

This is the doctrine behind how Cortex v2 is changed, judged and retired. It is
not a process manual and not a checklist to paste into a pull request. It names
the primitives every change has to answer, the artifacts that carry them, and the
evidence a claim needs before anyone may rely on it.

The method exists because Cortex sells accountability: an institutional memory
whose beliefs are traceable, whose acceptance is governed, and whose deletions
propagate. A codebase that asks users to trust signed evidence has to hold its
own changes to the same standard.

## 1. What the method protects

Three properties outrank local convenience, and everything below is a way of
keeping them true while moving fast.

1. **Traceability** — any belief, acceptance and deletion traces to the record
   that produced it.
2. **Replaceability** — a unit can be replaced without coordinated rewrites in
   its consumers, because the contract is what is preserved.
3. **Retirement** — removing a path is a first-class change with its own
   evidence, because stale derived artifacts are this product's failure mode.

## 2. The seven primitives

Each primitive answers one question and has exactly one owning artifact inside
this repository. The point is not to produce seven documents; the point is that
the answer exists where the next maintainer will look.

| Primitive | Question | Owning artifact | Finish condition |
| --- | --- | --- | --- |
| Intent | What must remain true, for whom, and why? | `docs/engineering/ARCHITECTURE-CONTRACT.md`, obligation table | A replacement author understands the promises without reading this code |
| Compilation | What shape must an implementation fit? | same file, unit and boundary map | The candidate fits the target and does not redesign neighbours |
| Evaluations | How do we know the promise survived? | `docs/engineering/EVALUATION-STATS.md`, `evals/` | A frozen gate judges the candidate against the intent |
| Provenance | What produced this claim? | `.cortex/checkpoint.md`, `.cortex/runs/<run>/run.json` | Inputs, commands and outcomes are recoverable |
| Pace | How cautiously may this layer move? | slow-versus-fast layer table in the contract | Compatibility effort matches consequence and dependency position |
| Deletion | Can the old path disappear safely? | consumer inventory, retirement condition | Removal preserves known obligations |
| Compaction | What no longer earns its complexity? | one authoritative home per rule | The next change needs less incidental knowledge |

**Intent.** An obligation is written as a promise about observable behaviour,
not as a description of code. "Rejected values are never retrievable" is intent;
"the tombstone table is checked in recall" is compilation. Intent statements are
versioned, dated and owned, and survive the implementation that first satisfied
them.

**Compilation.** Implementing intent inside an explicit architectural target
that names units, boundaries, ownership, communication, lifetimes and the
freedoms an implementer may use without asking. Compilation is not code
generation; it is the decision about where a change is allowed to happen.

**Evaluations.** A separate, versioned selection of checks. The oracle — the
justified source of expected behaviour — must be independent of the candidate;
an evaluator that reads the implementation's internals is a regression test.

**Provenance.** Every non-trivial stage leaves a receipt: what ran, against which
inputs, with which result and limits. In this repository that is the checkpoint
plus the run record; in the product it is the signed evidence record plus the
audit chain — the same discipline at different scales.

**Pace.** Not every layer deserves the same caution. A retrieval boost constant
can move weekly; the evidence envelope and tombstone format move once and then
carry compatibility obligations. Pace follows dependency position and recovery
cost, never directory names.

**Deletion.** Removing a belief from the graph is the product's hardest problem:
derived edges, summaries, vectors and synced copies must all follow. The same
rule applies to the codebase. A path is removable only when its consumers are
inventoried and its obligations are known.

**Compaction.** Complexity that no longer buys change is retired. Two documents
stating one rule is a defect, because the next maintainer will follow the wrong
one. Compaction keeps one authoritative home per rule and turns the rest into
links.

## 3. Proportionality

The primitives are constant; the paperwork is not.

| Change size | Required artifacts | Typical evidence |
| --- | --- | --- |
| Patch | Checkpoint line, existing checks for the touched paths | Typecheck, unit test |
| Slice | Slice record, affected obligations, oracle and result | Behavioral gate on the integrated candidate |
| Replacement | Frozen gate, survival pack, consumer inventory, substitute demonstration | Substitution run plus state and effect compatibility |

A patch that grows a new state owner, intermediary, dependency or long-lived
resource has stopped being a patch: reassess scope. Proportionality also applies
upward — no replacement-grade gate for a prototype nobody depends on, and no
foundational format change on patch-grade evidence.

## 4. Evidence claims

A completion statement must name the stage it qualified. The vocabulary is
narrow on purpose.

| Claim | Required basis |
| --- | --- |
| `verified` | Defined objective; relevant intent and boundary; all applicable required checks passed on the final integrated candidate; retrievable evidence |
| `replacement-demonstrated` | A surviving oracle, an identified alternate implementation, supported consumers and state preserved, no required consumer change, valid substitution gate |
| `reconstruction-demonstrated` | Substitution evidence plus a fresh-context rebuild from the survival pack alone |
| `operationally-observed` | An identified deployed artifact and representative runtime evidence meeting an observation policy |
| `retired-and-compacted` | The obsolete runtime path and eligible temporary machinery removed, obligations accounted for, removal verified |

Rules that keep the vocabulary honest:

- A unit test that passes is evidence about that unit, not about a model, a
  replacement or a deployment.
- A gate frozen for one candidate does not transfer without rechecking its
  inputs. Changed fixtures, models, environments or contracts invalidate the
  judgment, not the candidate.
- Build evidence is variant-specific: the artifact that was qualified is the
  artifact that gets introduced.
- Unrun checks stay unrun, and a later pass never rewrites an earlier failure.
  Preserve the failed whole-run result beside the successful rerun.

## 5. Boundary replaceability

Replaceability is exercised, not inferred from a diagram.

- Every unit that can change independently has a named boundary: what consumers
  may rely on, what is free inside, and who owns the seam.
- The oracle sits on the consumer side of the boundary. If judging a candidate
  requires importing its internals, the boundary is decorative.
- The WriteGateway is Cortex's canonical seam. Every mutation passes through it,
  so a storage, derivation or sync implementation can be replaced behind it as
  long as its obligations hold.
- A substitution experiment removes the old runtime implementation, keeps the
  oracle, and runs the surviving obligations against the alternate. Success is
  "supported consumers and state preserved", not "the new code compiles".
- When the experiment is impossible because state cannot be reconstructed, that
  is a finding about the state boundary, not a reason to skip it.

## 6. Diagnose before repair

The most expensive mistake in this repository is repairing the wrong layer.
Classify first, then act.

| Observation | Likely layer | Next action |
| --- | --- | --- |
| Candidate violates an accepted obligation | Implementation | Repair with a predicted discriminating observation |
| Obligations contradict each other or are unstated | Intent | Resolve intent before touching code |
| Candidate fights its neighbours or needs consumer edits | Target / boundary | Revise the boundary explicitly |
| Gate accepts a known-bad candidate, or rejects a known-good one | Evaluation machinery | Repair the gate; keep the candidate until product evidence says otherwise |
| Nothing runs, or runs differently than in CI | Environment | Restore prerequisites or record blocked verification |
| Iterations stop converging | Design | Revisit the target; stop stacking local patches |

A corrected evaluator creates a new gate basis, not a new candidate. And if
repair reveals an unmodelled protocol or lifecycle responsibility, the target was
wrong — say so.

## 7. Pace and layer classification

- **Slow layer** — evidence envelope, signed records, tombstone and audit
  formats, schema ids, MCP tool names, on-disk state. Months-to-years lifetime,
  many consumers, expensive reversal. Requires compatibility proofs, migration
  rehearsal and an explicit retirement horizon.
- **Shared product layer** — retrieval policy, acceptance policies, adapters,
  SDK and CLI surfaces, projections. Multiple consumers, meaningful persistence.
  Requires contract and integration evidence and version awareness.
- **Fast layer** — ranking constants, prompts, portal presentation, internal
  helpers. Contained consumers, reversible state. Requires a focused behavioural
  gate and fast feedback.

Classify the actual dependency position. A small diff to a slow-layer format is a
slow-layer change, and it needs slow-layer evidence.

## 8. The working loop

1. **Baseline** — record the tree, inputs and existing failures for this scope.
2. **Intent** — state the promises kept and the delta accepted.
3. **Target** — name the unit, boundary, consumers, pace and recovery.
4. **Oracle** — freeze the gate and the required selection before judging.
5. **Implementation** — build the smallest justified candidate.
6. **Evaluation** — run the gate on the integrated candidate; record limits.
7. **Introduction** — release or hand off the artifact that was qualified.
8. **Observation** — collect runtime evidence, correct knowledge, keep new cases.

These are logical gates for one slice, not a waterfall across the product:
existing records and checks can satisfy them, but each is satisfied or open.

## 9. Invalidation

Cortex's derivation model is the model for its engineering dependencies.

```text
intent → architecture and contracts → implementation units
intent and contracts → evaluations and documentation
implementation plus build inputs → deployable artifact
artifact plus gate, fixtures and environment → judgment
deployed artifact plus runtime evidence → operational claim
```

An edge means "revalidation may be required", not "regenerate everything".
Traverse the affected edges, mark claims stale, run the checks the obligations
require, leave unrelated evidence alone. If intent disappears, retire.

## 10. Deletion and compaction

Deletion has a consumer list, an isolation proof and a recovery path. In the
product it is a cascade: withdraw the belief, rebuild from retained support,
republish what predecessors no longer close. In the repository it is the same
shape — find consumers, prove isolation, remove the path, verify obligations.

Compaction is the quieter half: when two rules describe one behaviour, keep the
authoritative home, replace the other with a link, and record the revisit trigger
that would split them again. A mechanism that no longer lowers the cost of the
next change is a retirement candidate.

## 11. Failure modes

- **Seven documents, no decisions.** Primitive artifacts filled in mechanically
  are paperwork, not intent.
- **Gate lowered to fit the candidate.** The candidate is the variable; the gate
  is not.
- **Oracle reading the implementation.** Agreement with itself is not evidence.
- **Parallel branches writing.** Two writers on one path set is a boundary
  defect, not a merge inconvenience.
- **Partial results presented as complete.** A join that proceeded without a
  required branch is degraded, not green.
- **Stale evidence reused.** Cached judgments hold only while inputs,
  environment and contract closures still match.
- **Deletion without a consumer inventory.** Derived artifacts survive and the
  product lies about what it knows.

## 12. Closing a change

Before calling work done, confirm:

- objective, promises and accepted delta are explicit;
- affected obligations are satisfied or explicitly open;
- the gate ran on the integrated candidate, with its limits recorded;
- documentation and pointers agree with the receipts;
- no secret, customer name or internal hostname is committed;
- remaining work, its owner and its success criterion are named.

A slice closes when its record says what was proved, what was not, and what the
next change should be.
