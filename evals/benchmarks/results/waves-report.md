# Cortex Benchmark — Wave Progression

Composite score `S = 100 * Σ weightᵢ · scoreᵢ` over all six pillars (P1 0.22, P2 0.14, P3 0.18, P4 0.20, P5 0.11, P6 0.15).

**Stopping rule:** converge when `|ΔS| < 0.3` percentage points, `ΔS ≥ 0`, and there are zero hard regressions (forbidden hits = 0, cross-tenant leaks = 0, audit chains valid).

Hard gates: `forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid`. Paired Δ / 95% CI come from `python3 evals/cli.py compare --seed 42 --json` over each wave's per-query pass/fail vectors (Δ in score points, CI in points).

Generated: 2026-12-08T23:11:04.630Z

| Wave | Label | Split | Mode | P1 | P2 | P3 | P4 | P5 | P6 | S | Hard gates | Δ | 95% CI | Verdict | Converged |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| wave-0 | Baseline (pre-KG-auto-extract) | dev | local | 0.661 | 0.404 | 0.789 | 1.000 | 0.828 | 0.783 | 75.26 | ✅ pass | — | — | baseline | — |
| wave-0 | Baseline (pre-KG-auto-extract) | test | local | 0.631 | 0.504 | 0.809 | 1.000 | 0.833 | 0.800 | 76.65 | ✅ pass | — | — | baseline | — |
| wave-1 | FTS5 Porter BM25 hygiene + coverage + stopword-clean bigram embedder | dev | local | 0.724 | 0.603 | 0.935 | 1.000 | 0.885 | 0.800 | 82.95 | ✅ pass | +7.69 | [9.34, 18.07] | improved | ❌ open |
| wave-1 | FTS5 Porter BM25 hygiene + coverage + stopword-clean bigram embedder | test | local | 0.692 | 0.678 | 0.912 | 1.000 | 0.894 | 0.800 | 82.98 | ✅ pass | +6.33 | [6.22, 13.25] | improved | ❌ open |
| wave-2 | Zero-LLM Auto-KG extraction + 3-hop title-boosted bridge PPR | dev | local | 0.751 | 0.610 | 0.938 | 1.000 | 0.885 | 0.800 | 83.68 | ✅ pass | +0.72 | [0.00, 3.01] | inconclusive | ❌ open |
| wave-2 | Zero-LLM Auto-KG extraction + 3-hop title-boosted bridge PPR | test | local | 0.739 | 0.690 | 0.898 | 1.000 | 0.892 | 0.800 | 83.91 | ✅ pass | +0.93 | [1.81, 5.22] | improved | ❌ open |
| wave-3 | 2-round bridge chaining + synonym edges + IDF core-term FTS + communities + temporal intent | dev | local | 0.758 | 0.618 | 0.937 | 1.000 | 0.885 | 0.800 | 83.93 | ✅ pass | +0.25 | [-1.21, 1.81] | inconclusive | ✅ converged |
| wave-3 | 2-round bridge chaining + synonym edges + IDF core-term FTS + communities + temporal intent | test | local | 0.737 | 0.720 | 0.892 | 1.000 | 0.891 | 0.800 | 84.15 | ✅ pass | +0.24 | [-0.60, 2.61] | inconclusive | ✅ converged |

## Frozen test manifests (SHA-256 over sorted test query ids)

| Wave | Mode | Manifest hash |
| --- | --- | --- |
| wave-0 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-1 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-2 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-3 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |

Per-query outcomes for paired comparisons live in `.cortex/runs/` (gitignored). `--dev-errors` prints axial failure modes for the DEV split only; the frozen test split never leaks per-item failure hints.
