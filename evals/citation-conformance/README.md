# Citation Conformance & Verbatim Quote Coverage (`cortex/citation-conformance@1`)

Deterministic, zero-key, fictional evaluation of Cortex's citation verifier
(`docs/v2/22` §3, `docs/v2/04` §3.7 / §6.3).

The suite drives the real `CortexEngine.assertBelief()` verifier and reports:

| Metric | Definition |
| --- | --- |
| `evidenceResolutionRate` | citations resolving to intended evidence / all attempted citations |
| `verbatimQuoteCoverage` | evidence-derived beliefs with ≥1 verified quote / all evidence-derived beliefs |
| `unquotedBeliefRate` | evidence-derived beliefs with no quote / all evidence-derived beliefs |
| `unresolvedCitationRate` | failed citation attempts / total attempts, broken down by exact cause |
| `misattributionRejectionRate` | wrong `evidence_id` quotes rejected / misattribution attempts (must be 100%, positive control required) |
| `nonVerbatimRejectionRate` | paraphrased quotes rejected / non-verbatim attempts (must be 100%, positive control required) |
| `staleCitationRate` | citations stale after retraction/deletion or `as_of` filtering / tracked citations |
| `quoteDroppedDenominator` | `quoteDropped / extracted` ratio helper with validated counters |

`citations_unresolved` causes covered:
`quote_not_found`, `quote_not_verbatim`, `parent_missing`,
`parent_cross_scope`, `parent_retracted`, `parent_mismatch`.

Every binary rate reports `(passed, n)`, the rate and exact **Wilson 95%**
confidence intervals (`evals/credibility/src/stats.ts`), and the run emits a
verified `cortex/benchmark-manifest@1` receipt
(`evals/credibility/src/manifest.ts`).

## Run

```bash
bun test evals/citation-conformance/test
```

Programmatically:

```ts
import { runCitationConformanceEval } from "./src/runner.ts";

const run = await runCitationConformanceEval({
  generatedAt: "2026-12-17T12:34:56.789Z",
  gitCommit: "<40-hex-commit>",
});
console.log(run.metrics, run.manifest);
```

## Invariants

- Zero new `CORTEX_*` environment variables.
- Zero network calls, zero LLM calls; the deterministic 256-dim embedder is used.
- All corpus text is fictional; the manifest is leak-scanned and public-safe.
- A failed quote always rejects the belief: no silent downgrade.
