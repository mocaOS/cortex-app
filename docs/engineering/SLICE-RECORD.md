# Slice Record

One record per slice. Copy the template, keep it short, delete what does not
apply. A patch needs a checkpoint line, not a record; a replacement needs the
record plus a frozen gate and a survival pack.

```text
Slice: <short name>            Date: <yyyy-mm-dd>       Owner: <name or agent>
Mode: <bootstrap | feature | repair | migration | replacement | retirement>
Phase / rung: <gate reached | evaluation rung reached>

Why
  Objective: <the change this slice makes>
  Expected benefit: <which future change gets cheaper, or which failure goes away>
  Completion criterion: <observable, testable>

Promises
  Kept: <OB ids and behaviour that must not change>
  Accepted delta: <what is allowed to change, and for whom>
  Open: <promises deferred, with the reason>

Boundary
  Unit: <what can change coherently>
  Owners: <state and effect owners>
  Consumers: <who relies on this boundary>
  Pace: <slow | shared | fast, and why>
  Permitted changes: <what the slice may touch>

Verify
  Oracle: <justified source of expected behaviour>
  Cases: <healthy case and a plausible violation>
  Gate: <required checks, frozen before judging>
  Baseline: <tree state and known failures>
  Commands: <exact commands and environment>

Result
  Candidate: <commit or artifact identity>
  Gate result: <pass | fail | degraded, with the gap>
  Evidence: <paths to run records, reports, logs>
  Limits: <what this result does not prove>

Next
  Remaining: <selected action, owner, success criterion>
  Backlog: <follow-ups and where they live>
```

## Notes for filling it in

- **Why** is about value, not activity. "Replaced the embedder" is activity;
  "ranking no longer degrades when the model changes" is value.
- **Promises** name obligation ids from
  `docs/engineering/ARCHITECTURE-CONTRACT.md`. If the slice invents a new
  promise, add it there in the same change.
- **Boundary** answers the next-change test: which consumers would have to
  change if this is wrong.
- **Verify** must be frozen before the candidate is judged. A check added after
  seeing results is regression cover, not a gate.
- **Result** states the evidence claim in the method's vocabulary — `verified`,
  `replacement-demonstrated`, `reconstruction-demonstrated`,
  `operationally-observed`, `retired-and-compacted` — and names the stage it
  qualified.
- **Next** is a decision, not a wish list. If the slice closes, say so and name
  the revisit trigger that would reopen it.
- Keep the record under a page. Long slices keep detail in run records and
  reports; the slice record stays a navigation aid.
