# Wave 55 §8 access-study protocol

Predeclared study artifacts for the Wave 55 Access promotion gate. No recruitment
or live trials have been run, and all participant outcomes are empty.

- `protocol.json` — canonical machine-readable protocol: scripted workshop
  scenario (`study-workshop-01`, family `workshop`), task IDs, bilingual
  participant script content, timing-sheet schema and failure rubric.
- `access-protocol.md` — rendered human protocol with the bilingual participant
  script (English and German), timing sheet rules, accessible input matrix and
  predeclared failure rubric.
- `timing-sheet.csv` — blank 20-participant timing sheet (10 `en`, 10 `de`);
  every outcome cell is empty.
- `accessible-input-matrix.csv` — blank manual-review matrix covering keyboard,
  NVDA, VoiceOver, 200% zoom, reduced motion, both locales and a separate
  cross-language check for critical tasks `CT-1`–`CT-4`.
- `study.ts` — pure protocol validation, artifact renderers and timing/access
  scoring functions.
- `render.ts` — regenerates the rendered artifacts and checks for drift.
- `test/study.test.ts` — positive controls plus discriminating negative
  controls for thresholds, blank outcomes, manual review modes and protocol
  mutations.

Regenerate and check artifacts:

```sh
bun --no-env-file run evals/decision-support/study/render.ts
bun --no-env-file run evals/decision-support/study/render.ts --check
bun --no-env-file test evals/decision-support/study/test
```

Predeclared gate: at least 18 of 20 new participants complete cited recall within
300 s and correction within 600 s, each from a clean start. All critical tasks
must pass keyboard, NVDA, VoiceOver, 200% zoom, reduced motion and both walkthrough
languages (`en`, `de`), with cross-language questions exercised separately. Review
is against WCAG 2.2 AA; automated checks alone confer no conformance claim. Missing
evidence is `unmeasured`, never `pass`, and unfinished tasks stay in the denominator.
