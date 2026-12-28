# Continuous-learning replay (Wave 89)

Evaluator-only controls for spec 27 section 2 / plan section 2. They use
disposable SQLite stores, generated local principals and fixed clocks; no
network, product changes or installed daemon are required.

## Run

```bash
timeout -k 5 60 bun --no-env-file evals/reproduce/src/p89-replay.ts
```

The CLI prints one JSON document with schema `cortex/p89-replay@1` and exits
`0` only when every instrument self-check is valid. Exit `1` means a broken
instrument control (bad shape, failed synthetic positive/negative predicate
check, failed distinct-process/cleanup check or failed roster nonvacuity).
`instrumentValid` is separate from `productFindings`; product observations such
as an unrecovered expired lease (`expiredLeaseShape: "frozen_stuck"`), leaked
projection blocks or stale-handoff acceptance remain diagnostics and do not
fail the instrument exit code. Raw observations stay under `controls`.

Reference resolution and receipt validation can also be run directly:

```bash
timeout -k 5 60 bun --no-env-file evals/reproduce/src/p89-receipts.ts <expected.json> <rows.json>
```

Receipt CLI exits `0` linkage-valid, `1` invalid and `2` usage. Paths in the
replay JSON are sanitized (`<home>`, `<tmp>`); reference observations use
paths relative to the disposable snapshot root.

## Controls and raw metrics

| Control | Observation | Instrument self-check | Product finding |
| --- | --- | --- | --- |
| Admission | `denied`, `inserted`, `replayed`, `changed`, `evidence`, `orders`, `egress` from public `captureSessionTurns` across reopen | synthetic `checkAdmission` positive/negative and changed-is-diagnostic mutations | `admissionClean` |
| Lease pre/post-expiry | distinct Bun child reopens the store; `preExpiry` at 999 ms and `postExpiry` at 1001 ms with `initial/second/late/status` | known live/recovered shapes must pass/fail `leaseSafe`; shape only for observations | `liveLeaseExclusive`, `expiredLeaseRecovered`, `expiredLeaseShape` (`recovered`, `frozen_stuck` or `unexpected`) |
| Projection | `before`, `match`, `other`, `empty` active headings and `emptyStatus` from the Dispatch/Catering/Theater fixture | independent synthetic safe fixture, before-diagnostic and leak/wrong-topic negatives | `projectionSafe` |
| Distinct processes | two subprocess PIDs/principals, absolute private cwds and recalled source id | distinct valid PIDs/principals/cwds, cleanup, synthetic mimic/blank/relative rejections | `distinctProcessRecall`, `worldSeparated` |
| Reader | `maskedIds`, inverse size, masking result and wrong-polarity grade result (no LLM grading claim) | index-keyed masking, no original ID/prefix leak, invalid-ID rejection, exact citation-set and polarity negatives | `readerMaskingClean`, `wrongPolarityRejected` |
| Reference | canonical relative target paths and rejected invalid cases | workspace symlink resolves to real target; traversal/absolute/directory/missing/escaping entries throw | `referenceResolved` |
| Stale handoff | stale and matching results from public read-only `revalidateHandoffBeforeAction` after reopen | synthetic `handoffSafe` positive/mutated negatives; state counts unchanged | `staleHandoffRejected` |
| Incomplete rosters | `pairedWorlds` missing trial and `verifyReceipts` missing row; empty roster and invalid pass row | valid paired fixture known delta and valid minimal receipt accepted; missing/empty rejected; invalid pass row not counted in `passed` | `incompleteRosterRejected` |

Rosters are nonvacuous: `verifyReceipts([], [])` and empty expected rosters
are rejected, invalid rows never increment `passed`, and the expected receipt
roster is externally pinned to protect against both arms being missing. The
validator does not assume every diagnostic has exactly two arms.

Observed frozen-base raw metrics (local disposable controls, fixed clock
`1700000000000`, lease TTL `1000 ms`, seed `42`): admission `denied=true,
inserted=1, replayed=0, changed=1, evidence=0, orders=0, egress=0`; lease
pre-expiry `claimed / work_order.already_claimed / done / done`, post-expiry the
stuck diagnostic with `expiredLeaseShape: "frozen_stuck"` and
`expiredLeaseRecovered: false`; projection `before=[]`, post-refresh
`match=["catering","dispatch"]`, `other=["catering","dispatch"]`,
`empty=["catering","dispatch"]`, `emptyStatus="nothing_known"`,
`projectionSafe: false`; world two distinct subprocess PIDs/principals/private
cwds with the written source recalled (`worldSeparated: true`); reader
`maskingClean=true`, `wrongPolarityRejected=true`; stale handoff
`refresh_affected`/`stale_revision` versus matching `proceed`/`valid` with
`stateUnchanged=true`; rosters reject missing trials/rows, empty rosters and do
not count an invalid pass row. The frozen base exits `0`: product findings are
diagnostic and the instruments are valid.

## Linkage and limits

The replay instruments link to the earlier raw-row modules (`p73-raw-bundle.ts`,
`p73-threshold-engine.ts`, `p82-qualification-bundle.ts` and the P82 audit
modules) without replacing them: `pairedWorlds` recomputes paired world
statistics, `verifyReceipts` proves receipt/roster linkage and the replay
controls exercise the p89-sized boundaries. Receipt linkage is not product
quality: a complete roster of synthetic `fail`/`timeout` rows is valid linkage,
and a tool that only checks synthetic receipts does not qualify product quality.
The world probe is a substrate test (two local child processes and distinct
cwds) and makes no claim about unseen agents, real model readers, multi-host
distribution or full installed transport; stale handoff uses a synthetic
revision mismatch on read-only revalidation, not a full conflict workflow.
The observed frozen metrics above reproduce the spec 27 section 2 boundary
only; they are not a product-quality score.
