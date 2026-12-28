# Cortex Independent Reproduction Kit

Everything an external contributor needs to reproduce a Cortex benchmark run,
verify the emitted `cortex/benchmark-manifest@1` receipt offline, and submit a
public-safe third-party reproduction for the public ledger.

This kit is self-contained and offline by default. It adds **zero new
`CORTEX_*` environment variables** — only existing canonical model-role names
are read, and their values are never printed or written into a manifest.

## Contents

| File | Purpose |
| --- | --- |
| `README.md` | This guide: smoke, canonical reproduce, offline manifest verification and submission. |
| `continuous-learning.md` | Wave 89 evaluator-only replay CLI (`src/p89-replay.ts`) and control limits. |
| `REPRODUCTION-SUBMISSION.md` | Fill-in template for a structured third-party submission. |
| `verify-submission.ts` | Offline CLI and library validating a submission directory (`submission.json` plus `manifest.json`). |
| `test/verify-submission.test.ts` | Hermetic tests for the directory verifier. |

The reproduction runner itself lives at `evals/credibility/src/repro-runner.ts`,
and the manifest/leak verifier at `evals/credibility/src/manifest.ts`.

## Prerequisites

- Bun 1.2.x (or Node 22+) and Python 3.11+.
- A checkout of the exact commit you want to reproduce; record the full
  `git rev-parse HEAD`.
- Optional for the canonical `reproduce` profile: the live model roles and
  cached datasets listed below.

## 1. Zero-key smoke profile (under 5 minutes, no keys, no cache)

Run from the repository root:

```bash
# Optional preflight: runtimes, hardware, cache, git state, configured roles
timeout 60 bun run evals/credibility/src/repro-runner.ts preflight --profile smoke --json

# Zero-key smoke run (target under 5 minutes)
timeout 600 bun run evals/credibility/src/repro-runner.ts run --profile smoke \
  --out .cortex/runs/smoke --json
```

The smoke profile runs, in order:

1. `bun run evals/conformance/src/run-all.ts` — 41/41 frozen core checks plus
   the separate 9 paired multi-scope checks;
2. `bun run evals/abstention-bench/src/runner.ts` — the 90-query abstention and
   evidence-sufficiency benchmark;
3. `bun run evals/tier-ladder/src/run.ts --mock --scale quick` — the hermetic
   mock 4-tier ladder.

Each step is bounded by a 100-second timeout and its process group is reaped on
expiry. `smoke` is always `canonicalEligible: false` because it is a zero-key
mock profile. Outputs land in `--out` (default `.cortex/runs/repro-smoke`):
`manifest.json`, `summary.md`, and per-step reports under `steps/<step>/` (so
tracked `evals/*/results/` files in the checkout are not modified).

## 2. Canonical reproduce profile (under 60 minutes on the reference box)

### Reference box

- Linux `x86_64`
- 16 vCPU, 64 GB RAM, NVMe SSD
- Bun 1.2.x, Node 22.x, Python 3.11

A smaller machine is allowed; `preflight --profile reproduce` warns with
`hardware_below_reference` and the run may exceed the target.

### Live model roles (existing canonical env names only)

- `CORTEX_LLM_BASE_URL` (shared endpoint) or per-role overrides
  `CORTEX_EMBEDDING_BASE_URL`, `CORTEX_RERANK_BASE_URL`,
  `CORTEX_INGEST_BASE_URL`.
- `CORTEX_EMBEDDING_MODEL` (optional `CORTEX_EMBEDDING_DIM`),
  `CORTEX_RERANK_MODEL`, `CORTEX_INGEST_MODEL`.
- Matching `*_API_KEY` values (never printed or written to manifests).
- The live 60-query benchmark additionally uses `CORTEX_BENCH_BASE_URL` and
  `CORTEX_BENCH_API_KEY`.

### Dataset cache

Cache directory precedence: `--cache-dir` → `CORTEX_BENCH_CACHE_DIR` →
`~/.local/state/cortex-bench-cache`. The `reproduce` profile requires:

- `musique_ans_v1.0_dev.jsonl`
- `2wiki_val_100.json`
- `longmemeval_oracle.json`
- extracted `scifact/` directory

A missing role or cache entry is reported explicitly (variable or file names
only), marks the run `degraded` and sets `canonicalEligible: false`; it never
silently falls back to an offline result.

### Run it

```bash
# 1. Preflight (no secrets printed)
timeout 60 bun run evals/credibility/src/repro-runner.ts preflight --profile reproduce \
  --cache-dir ~/.local/state/cortex-bench-cache --json

# 2. Ensure the git worktree is clean (gitDirty: false for canonicalEligible)

# 3. Run the canonical profile (bounded target under 60 minutes)
timeout 3600 bun run evals/credibility/src/repro-runner.ts run --profile reproduce \
  --out .cortex/runs/reproduce \
  --cache-dir ~/.local/state/cortex-bench-cache

# 4. Verify the emitted manifest offline
timeout 60 bun run evals/credibility/src/repro-runner.ts verify \
  .cortex/runs/reproduce/manifest.json --json
```

Steps and budgets:

1. canonical 4-tier ladder
   `bun run evals/tier-ladder/src/run.ts --scale standard --cache-off --rerank-prefix`
   (2,700 s budget; 1,776 documents / 280 queries across 7 frozen suites);
2. conformance `bun run evals/conformance/src/run-all.ts` (180 s budget);
3. live 60-query bilingual benchmark
   `bun run evals/live-benchmark/src/runner.ts` (600 s budget).

Overall manifest status is `complete` only when every step exits 0 with no
warnings; otherwise `degraded`, `partial` or `failed` as appropriate.
`canonicalEligible` is `true` only for a complete run on a clean tree with zero
provider errors, no degraded model role and no degraded step.

## 3. Verify a manifest offline

```bash
# Reproduction runner verifier
timeout 60 bun run evals/credibility/src/repro-runner.ts verify \
  .cortex/runs/reproduce/manifest.json --json

# Raw manifest validator + leak scanner (library)
bun -e 'import { readFileSync } from "node:fs"; import { verifyBenchmarkManifest } from "./evals/credibility/src/manifest.ts"; const m = JSON.parse(readFileSync(".cortex/runs/reproduce/manifest.json", "utf8")); console.log(JSON.stringify(verifyBenchmarkManifest(m), null, 2));'
```

The manifest validator checks the `cortex/benchmark-manifest@1` schema, required
fields, canonical `manifestSha256` recomputation, `canonicalEligible`
consistency, the `n < 30` `lowSampleWarning` rule, and public-safety leaks
(private URLs, IPv4 literals, bearer tokens, `sk-`/`ctx_` keys, `/home/...`
paths). No network and no keys are needed.

## 4. Submit an independent reproduction

1. Create a per-submission directory under `evals/reproduce/submissions/` named
   `<YYYY-MM-DD>-<submitter>-<profile>` (for example
   `evals/reproduce/submissions/2026-12-20-acme-lab-reproduce/`) and copy the
   template into it:
   `cp evals/reproduce/REPRODUCTION-SUBMISSION.md evals/reproduce/submissions/<YYYY-MM-DD>-<submitter>-<profile>/`.
2. Place the following files inside that directory:
   - `submission.json` (`cortex/reproduction-submission@1`) matching the template;
   - `manifest.json` (`cortex/benchmark-manifest@1`) from your run;
   - optional raw logs or notes (public-safe only).
3. Verify the bundle locally:

```bash
timeout 60 bun run evals/reproduce/verify-submission.ts \
  evals/reproduce/submissions/<YYYY-MM-DD>-<submitter>-<profile> --json
```

4. Publish the bundle as a pull request to the repository with the exact
   command, hardware, OS, model IDs, runtime, discrepancies and failure log.
   Failed and divergent runs are welcome and published alongside matching runs;
   do not hide failed suites or earlier attempts.

### Programmatic verification

`verify-submission.ts` also exports `verifySubmissionDirectory(dir)`,
`verifySubmissionObjects(submission, manifest)`,
`parseVerifySubmissionCliArgs(argv)` and `runVerifySubmissionCli(argv, io)`.

### Tests

```bash
timeout 120 bun test evals/reproduce/test/verify-submission.test.ts
timeout 120 npx tsc --noEmit -p tsconfig.base.json
```

## Exit codes

- `verify-submission.ts`: `0` valid submission, `1` invalid submission, `2`
  usage error.
- `repro-runner.ts`: `run` returns `0` for `complete`/`degraded` and `1` for
  `partial`/`failed`; `verify` returns `0` valid and `1` invalid; preflight
  returns `0` when required runtimes are present; parse errors return `2`.
