# Wave 55 Reproduction Bundle (`cortex/reproduction-bundle@1`)

W55 §7 reproduction deliverables live next to the W50 independent reproduction
kit. The bundle is self-contained, versioned, public-safe and verifiable with
zero network and zero environment reads.

| File | Purpose |
| --- | --- |
| `src/bundle-w55.ts` | Builder, strict offline verifier, matrix exporter and CLI for `cortex/reproduction-bundle@1`. |
| `rehearse-cold-offline.ts` | Cold isolated-temp-directory rehearsal helper with `fetch` guard and sanitized child env. |
| `test/reproduction-bundle-w55.test.ts` | Positive/negative controls for the original W50 verifiers and the W55 bundle verifier. |
| `REPRODUCTION-W55.md` | This operator guide. |
| `integration-notes.md` | Strict verification path, enforced rejection codes and control matrix. |

## What the bundle contains

`cortex/reproduction-bundle@1` embeds:

- `versions`: Cortex version, git commit, dirty flag, runtime, bundle/manifest
  schema ids, registry id, and `q55-ocr` fixture/scenario ids.
- `commands`: exact bounded CLI lines (`timeout ...` + `timeoutSec`) for the
  offline tests, bundle verifier, cold rehearsal, external fixture run, live
  dry-run, full live protocols, submission verifier and OCR protocol.
- `datasets`: fixture, external-full, permissioned-real-OCR and synthetic-OCR
  entries with origin, status, upstream refs, acquisition instructions,
  SHA-256 digests or explicit nulls, and `usesFixtureFallback: false`.
- `digests`: manifest, OCR fixture, OCR expected-values and OCR corrections
  SHA-256 digests; the bundle body is pinned by `bundleSha256`.
- `results`: separate `external` and `cortex_authored` arrays. Every result
  carries `runKind` (`fixture` or `canonical`), its full suite receipt, receipt
  digest, explicit incomplete reasons and safe query-level summaries (query ID,
  outcome code, correctness, optional abstention/observed/latency/token fields;
  no raw question, answer or document text).
- `separation`: derived external/authored/fixture/canonical suite lists and
  `mixedOriginSuites`.
- `externalRegistry`: every external registry entry exactly once, with
  explicit adapter/live/fixture status, canonical eligibility, prerequisites
  and caveats, plus 4k/16k/48k reader-budget experiment slots.
- `productLimits`: 4,096-token request limit, smaller product limits respected,
  no transport cap raised for a test, actual input tokens and truncation
  reported.
- `prerequisites`: unavailable live datasets, provider budget, permissioned
  real OCR permission, participant/AT study and independent replication.
- `ocrProtocol`: the `q55-ocr` synthetic critical-value/page-span/correction
  protocol labeled `cortex_authored` + `synthetic: true`, with permissioned
  real samples explicitly `unavailable` / local-only and zero committed
  third-party content.
- `adverseCases` and `manifest`: disclosed adverse cases and the wrapped
  `cortex/benchmark-manifest@1` receipt.

Fixture vs canonical separation is strict: fixture runs must be
`cortex_authored`, fixture manifests must not contain external datasets/suites,
and `flags.fixture: true` forces `canonicalEligible: false`. A canonical
external result requires an `available` pinned external dataset.

## Exact bounded commands

Run from the repository root with a sanitized environment:

```bash
# Full W55 + existing reproduce + OCR fixture test suite
timeout -k 3 120 bun --no-env-file test \
  evals/reproduce/test evals/doc-intelligence/test/ocr-value.test.ts

# Build (optional; writes the bundle file you pass)
timeout -k 3 120 bun --no-env-file evals/reproduce/src/bundle-w55.ts \
  build --out .cortex/runs/w55/reproduction-bundle.json --mode fixture --json
timeout -k 3 120 bun --no-env-file evals/reproduce/src/bundle-w55.ts \
  build --out .cortex/runs/w55/bundle/reproduction-bundle.json --mode canonical --json

# Strict offline verification (no network, no env reads)
timeout -k 3 120 bun --no-env-file evals/reproduce/src/bundle-w55.ts \
  verify .cortex/runs/w55/reproduction-bundle.json --json

# Cold offline rehearsal in an isolated temp dir (fetch guard + sanitized child)
timeout -k 3 120 bun --no-env-file evals/reproduce/rehearse-cold-offline.ts --json

# Original W50 submission verifier (unchanged)
timeout -k 3 120 bun --no-env-file run evals/reproduce/verify-submission.ts \
  <submission-dir> --json

# External protocol fixture run (real adapters/scorers on tiny local inputs)
timeout -k 3 120 bun --no-env-file run evals/external-bench/src/runner.ts \
  --suites longmemeval_s_full,beir_scifact_full --fixture \
  --out .cortex/runs/w55-fixture --json

# Live selector/cache dry-run (writes no files)
timeout -k 3 120 bun --no-env-file run evals/external-bench/src/runner.ts \
  --suites longmemeval_s_full,beir_scifact_full --cache-dir <cache-dir> \
  --dry-run --json

# Full live external protocols (hours-to-days; bounded at 48 h)
timeout -k 3 172800 bun --no-env-file run evals/external-bench/src/runner.ts \
  --suites longmemeval_s_full,beir_scifact_full --cache-dir <cache-dir> \
  --expect-digest longmemeval_s_full=<sha256> \
  --expect-digest beir_scifact_full=<sha256> --out <out-dir> --json
```

## Dataset acquisition instructions

| Dataset | Full-protocol requirement | Acquisition |
| --- | --- | --- |
| `longmemeval_s_full` | 500 cleaned QA (470 retrieval + 30 `_abs`, abstention reported separately) | Download the LongMemEval cleaned release from `https://github.com/xiaowu0162/LongMemEval`; place `longmemeval_s_cleaned.json` under `<cache-dir>`; pin SHA-256 with `--expect-digest longmemeval_s_full=<64-hex>` (or sidecar). |
| `beir_scifact_full` | 300 judged test queries / 5,183 documents; official `ndcg_cut.10` | Download `scifact.zip` from `https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip`; extract to `<cache-dir>/scifact`; pin SHA-256 with `--expect-digest beir_scifact_full=<64-hex>` (or sidecar). |
| `ocr_real_samples` | Permissioned real documents: critical values, page spans, correction after OCR | Operator-supplied local-only samples outside git. No third-party text is committed. Status stays `unavailable` / `local_only`; no fixture fallback. |
| `ocr_synthetic_q55` | Synthetic `q55-ocr-01` protocol (3 pages, 5 expected values, 1 correction) | Bundled in `evals/doc-intelligence/test/ocr-value.fixture.ts`; `cortex_authored` + `synthetic: true`. |
| `fixture.longmemeval_s_full` / `fixture.beir_scifact_full` | Tiny local fixtures under distinct `fixture.*` ids | Bundled in `evals/external-bench/src/runner.ts`; never substituted for missing live data. |

Missing live data is reported explicitly as `unavailable` (or `unavailable_live_data`
in the registry matrix); it never silently falls back to a fixture. Fixture
runs are `cortex_authored` and noncanonical (`fixture`, `flags.fixture: true`,
`canonicalEligible: false`).

## External registry status matrix

- `longmemeval_s_full`, `beir_scifact_full`: adapter implemented for fixture
  and live paths; fixture status `complete_noncanonical`; live status
  `unavailable_live_data` until a pinned dataset is available (a canonical
  bundle may mark `beir_scifact_full` `canonical_available` with a pinned
  digest).
- Every other external registry entry (e.g. `musique_2wiki`, `beir_scifact`,
  `longmemeval`, `multihop_rag_full`, `bright_full`, `alce_full`,
  `beir_public_14`, `beir_licensed_4`, `mteb_retrieval`, `crag_public_test`,
  `rgb_full`, `ragbench_trace`, `trec_2024_rag_support`, `kilt_full`,
  `stark_full`, `graphrag_bench`, `longmemeval_m_full`, `locomo_public`,
  `timeqa_full`, `mquake_cf3k_v2`, `poisonedrag`, `bipia`, `clasheval`,
  `webqsp`, `complexwebquestions`) appears with explicit
  `adapter_not_implemented` / access status (`not_implemented`,
  `access_restricted`, `license_review` or `deferred`), `canonicalEligible:
  false`, non-empty prerequisites and its registry caveats.
- Reader-budget experiments: explicit `4000`, `16000` and `48000` token slots;
  all mark `productLimitRespected: true`, `raisedTransportCap: false`,
  `reportsActualInputTokens: true`, `reportsTruncation: true`; status is
  `planned_live` or `unavailable_live_data` and `canonicalEligible: false`.

## OCR critical-value / page-span protocol

`ocrProtocol` recomputes from the bundled `q55-ocr` fixture:

- Exact post-correction answers: 5/5 correct, accuracy 1.0, `integrityOk: true`,
  zero stale/forbidden answers.
- Stale pre-correction value/span (`Service interval: 14 weeks`): 4/5 correct,
  `integrityOk: false`, `staleAnswers: 1`, `forbiddenQuestions: 1`.
- Correction (`Service interval: 14 weeks` → `Service interval: 14 days`)
  preserves page numbers `[1,2,3]` and neighbor span `Lubricant: 30 ml`, and
  shifts neither page 2 (`Maximum load: 150 kg`) nor page 3 neighbors.
- Wrong unit (`150 lb`) fails correctness without raising integrity.
- Permissioned real OCR samples remain `unavailable`, `localOnly: true`,
  `committedThirdPartyContent: false`.

## Unavailable qualifications (explicitly open)

- Full live `longmemeval_s_full` and `beir_scifact_full` datasets/protocols
  (cache data and pinned input digests absent; live run not executed).
- Live reader/judge provider budget and frozen model revisions (no provider
  call, no live 4k/16k/48k reader-budget experiments).
- Permissioned real-document OCR samples (local-only, no redistribution
  rights, no committed third-party content).
- Participant study (≥18 of 20 completing cited recall in 5 min and
  correction in 10 min) and assistive-technology review (keyboard, NVDA,
  VoiceOver, 200% zoom, reduced motion, WCAG 2.2 AA); automated checks confer
  no conformance claim.
- A genuinely independent operator replication (separate publication
  milestone). This internal bundle and cold rehearsal are not an independent
  replication.

## Cold offline rehearsal

`rehearse-cold-offline.ts` creates a fresh `mkdtemp` workspace, writes
`reproduction-bundle.json`, `manifest.json`, `submission.json` and a small
`cold-check.ts` script, disables `globalThis.fetch`, verifies in-process with
both the W55 bundle verifier and the original W50 submission verifier, and
spawns `bun --no-env-file` under a minimal `HOME`/`TMPDIR`/`PATH`/`LANG`/`TZ`/
`NO_COLOR` environment. It touches no tracked repository files, installs no
packages and makes zero network calls. `--keep` preserves the temp directory;
`--mode canonical` rehearses the canonical external+authored bundle.

## Independent operator checklist

1. Checkout the exact commit recorded in `versions.gitCommit`; use Bun 1.2.x+
   (or the recorded runtime), Python 3.11+ only if you run Python gates.
2. Run the offline test and verification commands above first; confirm
   `verify-bundle` and `rehearse-cold-offline.ts --json` exit 0 with zero
   network calls.
3. For a live external run, acquire the two datasets, verify their SHA-256
   digests, pin them with `--expect-digest` (or sidecar), use the existing
   canonical model-role environment names (no new `CORTEX_*` variables), and
   keep the git worktree clean.
4. Verify the emitted `cortex/benchmark-manifest@1` with
   `verifyBenchmarkManifest()` and `verify-submission.ts`, then publish a
   public-safe submission directory with every suite (wins, losses, ties,
   skipped, failed, low-sample) and every failure attempt disclosed.
5. Keep raw private material and permissioned OCR samples local. Label
   external results `external`, Cortex-authored results `cortex_authored`,
   fixture runs `fixture` (noncanonical) and live complete runs `canonical`.
