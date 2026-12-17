# Cortex Credibility — One-Command Reproduction Runner & Manifest Verification

This directory owns the profile-driven reproduction harness that backs
`cortex benchmark run --profile <name>`, `cortex benchmark preflight --profile <name>`
and `cortex benchmark verify <manifest.json>`. The implementation lives in
`src/repro-runner.ts` and is intentionally self-contained:

- zero new `CORTEX_*` environment variables — it reads only existing canonical
  names via the environment (and never prints their values);
- manifests use the `cortex/benchmark-manifest@1` field names from doc 22 §1.1;
- every published artifact is public-safe: no URLs, IPs, secrets or private
  paths (model names are reduced to bare ids/revisions).

## The four profiles

| Profile | Target | What runs | Live models / cache |
| --- | --- | --- | --- |
| `smoke` | **< 5 min** | `conformance` (`run-all.ts`) + `abstention-bench` + `tier-ladder --mock --scale quick` | Zero-key, no dataset cache required |
| `reproduce` | **< 60 min** on the documented Tier-D reference box | Canonical 4-tier ladder `--scale standard --cache-off --rerank-prefix` + `conformance` + `live-benchmark` | Requires live model roles + cached datasets; missing prerequisites warn explicitly and mark the run `degraded` |
| `external` | **hours-to-days** (explicitly not a <1h run) | Full external benchmark runner `evals/external-bench/src/runner.ts --suites <selector>` | Fair external baseline arms may use live roles; dataset cache required |
| `production` | multi-hour operational lab | Synthetic `10k / 60k / 250k` evidence-record benchmark (`evals/ops-scale-bench/src/runner.ts --scales 10000,60000,250000`) | Synthetic workload; zero-key default roles |

Profile definitions are exported as `REPRO_PROFILES` (`smoke`, `reproduce`,
`external`, `production`) for programmatic callers and the docs/parity tooling.

### Documented Tier-D reference box

The `< 60 min` target for `reproduce` is defined on this documented reference
box:

- Linux `x86_64`
- 16 vCPU, 64 GB RAM, NVMe SSD
- Bun 1.2.x, Node 22.x, Python 3.11
- the three live roles (embedding, rerank, ingest) served over the existing
  OpenAI-compatible endpoint configuration (`CORTEX_LLM_BASE_URL` or the
  per-role `CORTEX_EMBEDDING_BASE_URL` / `CORTEX_RERANK_BASE_URL` /
  `CORTEX_INGEST_BASE_URL` overrides) with model IDs configured through
  `CORTEX_EMBEDDING_MODEL`, `CORTEX_RERANK_MODEL` and `CORTEX_INGEST_MODEL`
- the live bilingual benchmark additionally requires the existing
  `CORTEX_BENCH_BASE_URL` and `CORTEX_BENCH_API_KEY` names.

`preflight --profile reproduce` compares the host CPU/RAM with this reference
and emits a `hardware_below_reference` warning when a machine is smaller.

### Why `reproduce` explicitly warns (never silently degrades)

`reproduce` is the canonical reproduction claim. If any required live model
environment variable is missing, or any cached dataset
(`musique_ans_v1.0_dev.jsonl`, `2wiki_val_100.json`,
`longmemeval_oracle.json`, extracted `scifact/`) is absent, the runner:

1. records explicit warning messages containing only environment-variable
   **names** and dataset **filenames** (never values, URLs or absolute paths);
2. marks the affected live steps and the overall manifest status `degraded`;
3. sets `canonicalEligible: false`.

It never silently falls back to an offline/canonical-looking result.

### Why `external` is separate from the <60 min `reproduce` profile

The full external benchmark campaign (BEIR SciFact, LongMemEval-S full,
MultiHop-RAG full, BRIGHT 12 datasets, ALCE and the wider Priority-2 registry)
runs complete official protocols and fair baseline arms. Those runs last
**hours-to-days**, so folding them into `reproduce` would break the <60 min
contract. `external` takes an explicit `--suites <a,b,...>` selector and records
`origin: "external"` steps so external and Cortex-authored evidence are never
blended. `production` is likewise separate: it measures operational behavior
(cold/warm recall latency, peak RSS, DB/WAL size, audit-chain timing,
concurrency, crash/restart, backup/restore) on synthetic 10k/60k/250k workloads,
not retrieval quality.

## Running

From the repository root:

```bash
# Show help
bun run evals/credibility/src/repro-runner.ts --help

# Preflight: runtimes, RAM/CPU, cache, git state, configured roles, no secrets printed
bun run evals/credibility/src/repro-runner.ts preflight --profile smoke --json
bun run evals/credibility/src/repro-runner.ts preflight --profile reproduce --cache-dir ~/.local/state/cortex-bench-cache

# Zero-key smoke check (<5 min target)
bun run evals/credibility/src/repro-runner.ts run --profile smoke --out .cortex/runs/smoke --json

# Canonical reproduction (<60 min on the reference box)
bun run evals/credibility/src/repro-runner.ts run --profile reproduce \
  --out .cortex/runs/reproduce --cache-dir ~/.local/state/cortex-bench-cache

# Full external campaign on selected suites (hours-to-days)
bun run evals/credibility/src/repro-runner.ts run --profile external \
  --suites beir_scifact,longmemeval_s,multihop_rag --out .cortex/runs/external-1

# Synthetic operational scale lab (10k / 60k / 250k)
bun run evals/credibility/src/repro-runner.ts run --profile production --out .cortex/runs/production

# Plan only; never executes steps or writes files
bun run evals/credibility/src/repro-runner.ts run --profile reproduce --dry-run --json
```

CLI surface:

```
run --profile smoke|reproduce|external|production [--out <dir>] [--cache-dir <dir>]
    [--suites <a,b>] [--dry-run] [--json]
verify <manifest.json> [--json]
preflight --profile <profile> [--cache-dir <dir>] [--json]
--help
```

Cache directory precedence: `--cache-dir` → `CORTEX_BENCH_CACHE_DIR` →
`~/.local/state/cortex-bench-cache`.

## Outputs and status semantics

Every non-dry `run` writes to `--out` (default `.cortex/runs/repro-<profile>`):

- `manifest.json` — `cortex/benchmark-manifest@1` receipt with `gitCommit`,
  `gitDirty`, `cortexVersion`, actual UTC `executedAt`, `profile`, `status`,
  `canonicalEligible`, `datasets`, `models`, `flags`, `environment`, `seeds`
  (`bootstrapSeed: 42`, `samplingSeed: 42`, `resamples: 2000`), `accounting`,
  additive `warnings`/`steps`, and a canonical `manifestSha256`;
- `summary.md` — operator-facing step table, warnings, environment and model
  names, public-safe by construction.

Overall status (matching doc 22 §1.1):

- `complete` — all steps exited 0 with no warnings/degradation;
- `degraded` — all steps succeeded, but explicit degradation warnings exist
  (e.g. missing live env/cache on `reproduce`, a runner-reported fallback, or a
  degraded model role);
- `partial` — some steps passed and at least one failed or timed out;
- `failed` — every step failed/timed out, or the plan was empty.

`canonicalEligible` is `true` only for canonical-capable profiles when the run
is `complete`, the git worktree is clean, there are no warnings, no step is
degraded and `accounting.providerErrors === 0`. `smoke` is always
`canonicalEligible: false` because it is a zero-key mock profile.

Step timeouts are bounded per profile (`smoke` 100 s per step, `reproduce`
2700 s ladder / 180 s conformance / 600 s live benchmark, `external` and
`production` long bounded budgets). The default executor spawns argv directly
and reaps the process group on timeout; tests inject a mock executor.

CLI exit codes: `run` returns `0` for `complete`/`degraded` and `1` for
`partial`/`failed`; `preflight` returns `0` when required runtimes are present
and `1` otherwise; parse/usage errors return `2`; `verify` returns `0` valid,
`1` invalid.

## Verifying a manifest

```bash
bun run evals/credibility/src/repro-runner.ts verify .cortex/runs/reproduce/manifest.json
bun run evals/credibility/src/repro-runner.ts verify .cortex/runs/reproduce/manifest.json --json
```

`verify` checks:

1. readable file and valid JSON object;
2. strict JSON structure and required `cortex/benchmark-manifest@1` fields
   (`schema`, `gitCommit`, `gitDirty`, `cortexVersion`, UTC `executedAt`,
   `profile`, `status`, `canonicalEligible`, `datasets[]`, `models`,
   `flags`, `environment`, `seeds`, `accounting`);
3. `schema === "cortex/benchmark-manifest@1"`;
4. `manifestSha256` when present: a 64-hex digest recomputed over the canonical
   sorted-key, compact JSON of the manifest excluding `manifestSha256` itself
   (the field is optional for third-party receipts);
5. canonical-eligibility consistency (`gitDirty`, `providerErrors`, non-
   `complete` status cannot pair with `canonicalEligible: true`);
6. leak scan: no bearer/API keys, `key=value` secrets, IPv4 literals, private
   hosts (`localhost`, `.local`, `.internal`, `.lan`) or private paths
   (`/home/`, `/Users/`, `/root/`, `/mnt/`, `/private/`, Windows drive paths,
   `~/`). Public `datasets[].upstreamRef` URLs are allowed; all other URLs are
   flagged.

The result is a structured JSON-friendly object:

```ts
{
  path: string;
  ok: boolean;
  valid: boolean;
  exitCode: 0 | 1;
  checks: Array<{ id: string; passed: boolean; detail?: string }>;
  errors: string[];
  warnings: string[];
  leaks: Array<{ class: string; path: string }>;
  manifest?: unknown;
}
```

Use `ok`/`valid` and `exitCode` for automation; `errors` lists stable error
codes (`invalid_json`, `schema_mismatch`, `manifest_sha256_mismatch`,
`canonical_eligible_true_while_git_dirty`, `leak:<class>@<path>`, …) without
echoing secret values.

## Tests

```bash
timeout 120 bun test evals/credibility/test/repro-runner.test.ts
timeout 120 npx tsc --noEmit -p tsconfig.base.json
```

The unit suite uses an injectable executor and fake runtime/git probes to cover
all four profiles, `--dry-run`, preflight leak-safety, degraded/partial/failed
status marking, bounded timeouts, manifest writing and manifest verification.
