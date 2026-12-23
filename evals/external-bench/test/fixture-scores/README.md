# p50-scores fixture controls

Tiny Cortex-authored (`cortex_authored`, `canonicalEligible: false`,
`network: "none"`) inputs and hand-computed expected scores for the two
external-bench scoring paths. No runner edits; all fallback-free fixture ids
start with `fixture_`.

- `inputs.ts` — input-only originals (`originals.qa`, `originals.retrieval`).
  It imports no score/label module.
- `scores.ts` — evaluator-side labels and hand-computed expectations
  (`handScores.qa`, `handScores.retrieval`): exact-match, normalized F1,
  abstention, linear/exponential nDCG@10, Recall@10/100, MRR@10, MAP@100 and
  their macro means.
- `failures.ts` — plain mixed-variant failure fixtures plus the pure
  `assertSingleVariant` seam (`variant_mix`).
- `index.ts` — exports `originals`, `handScores`, `mixedVariantFailures` and
  types. All exported data is plain JSON-serializable.
- `fixture-scores.test.ts` — freezes the hand values through the real QA and
  BEIR scorers, checks originals/labels separation, and exercises positive and
  discriminating negative controls, including LongMemEval source mixing.
