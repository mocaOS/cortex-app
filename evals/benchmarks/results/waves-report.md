# Cortex Benchmark — Wave Progression

Composite score `S = 100 * Σ weightᵢ · scoreᵢ` over all six pillars (P1 0.22, P2 0.14, P3 0.18, P4 0.20, P5 0.11, P6 0.15).

**Stopping rule:** converge when `|ΔS| < 0.3` percentage points, `ΔS ≥ 0`, and there are zero hard regressions (forbidden hits = 0, cross-tenant leaks = 0, audit chains valid).

Hard gates: `forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid`. Paired Δ / 95% CI come from `python3 evals/cli.py compare --seed 42 --json` over each wave's per-query pass/fail vectors (Δ in score points, CI in points).

Generated: 2026-12-09T02:18:57.380Z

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
| wave-4 | Compositional clause decomposition + 2-hop entity->title chaining + sentence-window IDF + DE compounds | dev | local | 0.798 | 0.618 | 0.932 | 1.000 | 0.890 | 0.800 | 84.77 | ✅ pass | +0.85 | [0.30, 6.33] | improved | ❌ open |
| wave-4 | Compositional clause decomposition + 2-hop entity->title chaining + sentence-window IDF + DE compounds | test | local | 0.739 | 0.723 | 0.887 | 1.000 | 0.888 | 0.800 | 84.11 | ✅ pass | -0.04 | [-0.60, 4.22] | inconclusive | ❌ open |
| wave-5 | Transcript entity hygiene + first-person decomp guard + post-rerank global diversity | dev | local | 0.798 | 0.618 | 0.932 | 1.000 | 0.890 | 0.800 | 84.78 | ✅ pass | +0.00 | [0.00, 0.90] | inconclusive | ✅ converged |
| wave-5 | Transcript entity hygiene + first-person decomp guard + post-rerank global diversity | test | local | 0.739 | 0.723 | 0.905 | 1.000 | 0.888 | 0.800 | 84.43 | ✅ pass | +0.32 | [0.00, 1.41] | inconclusive | ❌ open |
| wave-6 | Title-anchor entity boost + memoized community global diversity + HippoRAG-2 recognition memory hook | dev | local | 0.797 | 0.618 | 0.932 | 1.000 | 0.887 | 0.800 | 84.72 | ✅ pass | -0.06 | [-0.60, 1.51] | inconclusive | ❌ open |
| wave-6 | Title-anchor entity boost + memoized community global diversity + HippoRAG-2 recognition memory hook | test | local | 0.739 | 0.723 | 0.905 | 1.000 | 0.881 | 0.800 | 84.37 | ✅ pass | -0.06 | [0.00, 0.00] | inconclusive | ❌ open |
| live-wave-0 | Live 4-model baseline (embed + rerank + decision + active round-robin communities) [limit=25] | test | live-4model | 0.830 | 0.863 | 0.898 | 1.000 | 0.852 | 1.000 | 90.88 | ✅ pass | — | — | baseline | — |
| live-wave-1 | Live 4-model + cognitive (IRCoT decomposer + synonyms + recognition memory) [limit=25] | test | live-4model | 0.894 | 0.716 | 0.905 | 1.000 | 0.865 | 1.000 | 90.50 | ✅ pass | -0.38 | [-8.05, 4.03] | inconclusive | ❌ open |
| live-wave-2 | Live 4-model + adaptive cognitive routing (IRCoT multi-hop + soft refutation-safe recognition memory) [limit=25] | test | live-4model | 0.911 | 0.800 | 0.905 | 1.000 | 0.857 | 1.000 | 91.97 | ✅ pass | +1.47 | [-3.36, 7.38] | inconclusive | ❌ open |
| live-wave-3 | Live 4-model + refutation-safe declarative claim fast-path (IRCoT multi-hop + soft recognition) [limit=25] | test | live-4model | 0.866 | 0.932 | 0.898 | 1.000 | 0.872 | 1.000 | 92.84 | ✅ pass | +0.87 | [-4.70, 4.70] | inconclusive | ❌ open |
| live-wave-4 | Live 4-model + evidence-guided IRCoT Hop-2 followUp (seed 42) + P3 soft recognition memory [limit=25] | test | live-4model | 0.844 | 0.912 | 0.927 | 1.000 | 0.882 | 1.000 | 92.71 | ✅ pass | -0.13 | [-3.36, 4.70] | inconclusive | ❌ open |

## Frozen test manifests (SHA-256 over sorted test query ids)

| Wave | Mode | Manifest hash |
| --- | --- | --- |
| wave-0 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-1 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-2 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-3 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-4 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-5 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| wave-6 | local | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| live-wave-0 | live-4model | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| live-wave-1 | live-4model | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| live-wave-2 | live-4model | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| live-wave-3 | live-4model | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |
| live-wave-4 | live-4model | `18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6` |

Per-query outcomes for paired comparisons live in `.cortex/runs/` (gitignored). `--dev-errors` prints axial failure modes for the DEV split only; the frozen test split never leaks per-item failure hints.
