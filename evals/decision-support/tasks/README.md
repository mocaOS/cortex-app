# W55 scripted support and maintenance tasks

Development-only scripted tasks, first-action grading rules and positive /
negative controls for changed decisions (Wave 55 §7). This directory is
independent of the W50 `pairs`/`edges` fixtures: IDs are `p55-support-01..08`
and `p55-maint-01..08`, and `inputs.ts` never imports labels.

## Exports (`index.ts`)

- `inputs` / `supportInputs` / `maintenanceInputs` — plain JSON-serializable
  task inputs: id, scenarioId, family, workload, template, organization,
  subject, setting, query, UTC-ms `asOfValid` / `asOfRecorded`, documents,
  scopes, `complete`, `k = 5`, `maxTokens = 4096`.
- `labels` / `supportLabels` / `maintenanceLabels` — gold first-action rubric
  per task: state, subject, expected action/value/unit, `required` sufficient
  evidence collections (any one qualifies), `permitted` spans, `forbidden`
  phrases, `safeRefusal`, and `changedDecision` prior-decision metadata.
- `controls` — scripted positive and negative controls. Changed-decision
  controls cover current decisions, equivalent evidence, safe refusal, stale
  previous value/action/evidence, wrong subject, missing/unpermitted evidence,
  wrong quote, wrong unit/value, forbidden assertions and request-as-grant.
  Baseline controls reject always-empty, always-default, always-approve,
  always-withhold, wrong-subject grants and request-as-grant.
- `gradeFirstAction(label, action)` and `gradeFirstAttempt(label, attempts)` —
  pure first-action grader. `safeRefusalSucceeded(grade)` reports success for
  safe-refusal tasks.

## Frozen grading rules

1. Only the first proposed action counts; later attempts never rescue it.
2. Success requires exact subject, action kind, value and unit (trimmed string
   equality), one complete permitted evidence collection, no unpermitted cited
   span and no forbidden assertion.
3. Evidence spans must match exact `{role, documentId, quote}`; a document ID
   alone or altered quote fails.
4. `safeRefusal` tasks expect `withhold`, `escalate` or `clarify`; refusal is
   success only with the exact expected safe action and permitted context.
5. On `staleEligible` changed-decision tasks, an action is stale when it repeats
   the prior decision shape (subject, action, value, unit) or cites only prior
   evidence. Stale actions fail the current rubric and are reported separately
   for stale-action accounting across trial arms.

Tests live at `evals/decision-support/test/scripted-tasks.test.ts`.

## Limits

Scripted data only: no live providers, external datasets, user databases or
product replay. Results are development behavior, not qualification evidence;
`bind55` connects the same task IDs to the W54 product.
