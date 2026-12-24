# W55 Strict Verification Path (`a29`)

The reproduction bundle has two independent verification layers, plus the
untouched W50 manifest/submission layer:

1. `verifyBenchmarkManifest(bundle.manifest)` from
   `evals/credibility/src/manifest.ts` (untouched W50 verifier) checks the
   wrapped `cortex/benchmark-manifest@1`: schema, required fields, digest,
   canonical eligibility consistency, fixture/external separation, leak scan
   and low-sample rule.
2. `verifyReproductionBundle(bundle)` (or `verifyReproductionBundleFile(path)`)
   from `evals/reproduce/src/bundle-w55.ts` wraps layer 1 and enforces all W55
   bundle rules below. It is pure and offline: no network, no environment
   reads, no writes.
3. `verifySubmissionDirectory(dir)` and `verifySubmissionObjects(submission,
   manifest)` from `evals/reproduce/verify-submission.ts` (untouched W50
   verifier) validate a submission directory; the cold rehearsal writes
   `manifest.json` + `submission.json` + `reproduction-bundle.json` in an
   isolated temp directory and runs both layers with a `fetch` guard and a
   sanitized child process.

`verifyReproductionBundleFile` rejects unreadable files and malformed JSON;
`verifyReproductionBundle` rejects non-object input.

## Enforced rejection conditions

| Condition | W55 issue code(s) | Primary controls in `test/reproduction-bundle-w55.test.ts` |
| --- | --- | --- |
| Empty manifest suites | `empty_suites` | `rejects empty suites and empty results even when rehashed`; plus original `manifest_no_suites` test |
| Empty results / empty runs | `empty_suites` (and `forge_canonical_eligible` if claimed) | same |
| Missing suite receipt object or orphan manifest suite | `suite_receipt_missing`, `suite_receipt_mismatch`, `receipt_digest_mismatch` | `rejects a missing suite receipt object and an orphan manifest suite` |
| Incomplete/partial run claiming `canonicalEligible: true` | `forge_canonical_eligible`, `incomplete_canonical_claim`, `incomplete_run_missing_reason` | `rejects incomplete/partial runs claiming canonicalEligible:true` |
| Fixture run claiming `canonicalEligible: true` | `forge_canonical_eligible`, `fixture_canonical_mix` | `forged canonicalEligible:true on a fixture run is rejected` |
| Empty run claiming `canonicalEligible: true` | `forge_canonical_eligible` | `rejects empty suites and empty results even when rehashed` |
| Degraded fallback claiming `canonicalEligible: true` | `forge_canonical_eligible`, `manifest_invalid` | `degraded fallback accepted only as noncanonical and forged canonical rejected` |
| Altered bundle digest / manifest digest / receipt digest / dataset digest | `bundle_sha256_mismatch`, `manifest_invalid`, `manifest_sha256_mismatch`, `receipt_digest_mismatch`, `dataset_digest_mismatch`, `dataset_hash_invalid` | `rejects altered hashes, receipt digests and dataset digests` |
| Fixture masquerading as canonical external | `fixture_masquerade_as_external`, `fixture_external_mix`, `fixture_canonical_mix` | `rejects fixture masquerading as canonical external` |
| Mixed / relabelled origins | `mixed_origins`, `origin_relabeled`, `separation_mismatch`, `external_registry_missing_entry` | `rejects mixed origins and relabelled external registry origins` |
| Raw private query fields / secrets / internal URLs / home paths | `raw_query_field`, `leak:private_url`, `leak:bearer_token`, `leak:api_key`, `leak:private_path` | `rejects raw private query fields, secrets, internal URLs and home paths` |
| Stale pre-correction OCR value/span integrity | `ocr_post_correction_mismatch`, `ocr_protocol_integrity`, `ocr_stale_pre_correction_mismatch`, `ocr_stale_value_integrity`, `ocr_protocol_check_failed`, `ocr_correction_hash_mismatch`, `ocr_neighbor_span_shifted` | `rejects stale pre-correction OCR value/span integrity and altered correction hashes` |
| Permissioned/third-party dataset available or fallback to fixture | `permissioned_real_ocr_available`, `unavailable_dataset_fixture_fallback`, `fixture_fallback_claimed`, `dataset_hash_missing` | `permissioned/third-party datasets stay explicitly unavailable and never fall back to fixture` |
| Incomplete external registry matrix or reader-budget slots | `external_registry_missing_entry`, `external_registry_status_invalid`, `reader_budget_missing`, `reader_budget_invalid`, `reader_budget_duplicate` | `requires the full external registry matrix, reader-budget slots and product limits` |
| Product limit / raised transport cap violation | `product_limit_violation` | same |
| Missing/invalid prerequisites or required kinds | `prerequisite_required_missing`, `prerequisite_kind_missing`, `prerequisite_dataset_mismatch`, `prerequisite_status_invalid` | positive controls + negative dataset mutations |
| Unbounded CLI command line | `command_not_bounded`, `command_timeout_invalid` | positive controls require every command to start with `timeout ` |
| Canonical external suite without available pinned dataset | `canonical_without_available_dataset`, `canonical_eligibility_mismatch` | positive fixture bundle (external dataset unavailable) + canonical bundle (beir available) |
| Malformed bundle file / JSON / non-object | `bundle_file_read_error`, `bundle_json_parse_error`, `bundle_not_object` | `bundle digest helper and file verifier reject malformed input` |

## Original untouched W50 verifiers tested independently

`evals/reproduce/test/reproduction-bundle-w55.test.ts` also exercises the
original W50 verifiers without relying on the W55 verifier:

- Positive: canonical manifest (`ok`, `canonicalEligible: true`, separated
  `externalSuites`/`authoredSuites`) and fixture manifest (`ok`,
  `canonicalEligible: false`, authored only) pass `verifyBenchmarkManifest`,
  `verifySubmissionObjects` and `verifySubmissionDirectory`.
- Empty suites: original manifest returns warning `suites is empty` (and
  `canonicalEligible: false`); submission boundary rejects with
  `manifest_no_suites`.
- Missing suite receipt fields: `verifyBenchmarkManifest` errors on
  `suites[0].n` / `suites[0].status`; `verifySubmissionObjects` reports
  `manifest_invalid`.
- Incomplete partial run claiming `canonicalEligible: true`: original
  `verifyBenchmarkManifest` errors `canonicalEligible is true ...`; submission
  reports `manifest_invalid`.
- Altered hashes: tampered `manifestSha256` and dataset `contentSha256` fail
  `verifyBenchmarkManifest` and `verifySubmissionObjects`.
- Degraded fallback: accepted only as noncanonical; forced
  `canonicalEligible: true` is rejected.
- Relabelled origin: rehashed relabel is accepted by original
  `verifyBenchmarkManifest` only with a refreshed submission digest; the old
  submission digest fails `manifest_sha256_mismatch`. W55 additionally rejects
  registry-based origin relabels even when rehashed.

## Layering notes

- W55 `canonicalEligible` is recomputed as: manifest canonical-eligible AND
  nonempty complete results AND every result canonical complete with
  `canonicalEligible: true` AND no fixture results AND every external suite has
  an `available` pinned dataset. A mismatch in either direction is an error
  (`forge_canonical_eligible` when claimed true, `canonical_eligibility_mismatch`
  when claimed false).
- `manifest.flags.fixture === true` forbids external datasets/suites/results and
  any canonical run; fixture runs must be `cortex_authored`.
- Result receipts must match manifest suites exactly by canonical JSON and by
  receipt SHA-256.
- `verifyReproductionBundle` rescans the canonical JSON bundle with the W50
  `scanManifestLeaks` scanner and restricts query summaries to safe keys
  (`queryId`, `outcome`, `correct`, `expectedAbstain`, `observed`, `latencyMs`,
  `inputTokens`).
- OCR protocol values are recomputed from the imported `q55-ocr` fixture on
  every verification; stored digests, correction span hashes, page numbers,
  neighbor span and post/stale score summaries must match exactly.
- Cold rehearsal (`rehearse-cold-offline.ts`) runs both fixture and canonical
  modes in-process and in a sanitized `bun --no-env-file` child, with
  `globalThis.fetch` replaced by a throwing counter and byte-for-byte
  unchanged-file checks.

## Frozen-file discipline

No frozen W50 files were modified (`evals/credibility/**`,
`evals/external-bench/**`, `evals/decision-support/**`,
`evals/abstention-bench/**`, `scripts/release/**`), nor p55-verify's
`evals/reproduce/test/offline-bundle.test.ts`, nor q55-ocr's
`evals/doc-intelligence/test/ocr-value.*`.

New files for W55 `a29`:

- `evals/reproduce/src/bundle-w55.ts`
- `evals/reproduce/rehearse-cold-offline.ts`
- `evals/reproduce/test/reproduction-bundle-w55.test.ts`
- `evals/reproduce/REPRODUCTION-W55.md`
- `evals/reproduce/integration-notes.md`

## Baseline observation

At the assigned parent (`240d93c39bdf218cd818f56431e16363ade3e86d`), the
pre-existing `evals/reproduce/test/offline-bundle.test.ts` test
`emits and verifies a noncanonical fallback step bundle from the runner`
fails with `run.status` received `"failed"` instead of `"degraded"`: the
untouched W50 `executeReproPlan` marks the `external` step failed when the
injected `fallbackExec` does not write a forwarded `manifest.json`. This is
independent of W55 `a29` changes and cannot be repaired in the frozen W50
`evals/credibility/src/repro-runner.ts` or the frozen p55-verify test;
`verify-submission.test.ts` and all W55 tests pass.
