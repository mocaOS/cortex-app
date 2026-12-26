# Cortex Independent Reproduction Submission

Copy this file into a dedicated submission directory under
`evals/reproduce/submissions/<YYYY-MM-DD>-<submitter>-<profile>/`, fill in every
field, and save the machine-readable block as `submission.json` beside your
run's `manifest.json`. Then run:

```bash
timeout 60 bun run evals/reproduce/verify-submission.ts <submission-dir> --json
```

A submission is accepted only when the verifier returns `ok: true` with zero
errors. Use `"discrepancies": []` only when there are genuinely none; failed and
divergent runs are published alongside matching runs, with every attempt
disclosed. Keep everything public-safe: no private hostnames, URLs, IPv4
literals, secrets or local filesystem paths.

## 1. Submitter and independence

- **Submitter name:**
- **Affiliation (person/team outside the Cortex maintainers):**
- **Contact (optional, public-safe):**
- **Independent (must be `true` for third-party submissions):**
- **Funding, employment or conflicts of interest:**

## 2. Run identity and command

- **Cortex version:**
- **Git commit (`git rev-parse HEAD`):**
- **Git worktree clean? (`gitDirty`):**
- **Profile (`smoke` | `reproduce` | `external` | `production`):**
- **Exact command executed:**
- **Manifest file (`manifest.json`):**
- **`manifest.json` SHA-256 (`manifestSha256`):**

## 3. Hardware and OS

- **OS / kernel:**
- **Architecture (e.g. x64, arm64):**
- **CPU count / model:**
- **Total memory (MB):**
- **Disk / storage:**
- **GPU (optional):**

These fields must agree with `manifest.environment` (`os`, `arch`, `cpuCount`,
`totalMemoryMb`).

## 4. Models

Read from `manifest.models`; list the IDs/revisions here for readers:

- **Embedder (`model`, `revision`, dimension):**
- **Reranker:**
- **Ingest model:**
- **Decomposer model:**
- **Reader model:**
- **Judge model:**
- **Any degraded model role and its reason (e.g. ONNX to CPU fallback):**

Never include endpoint URLs, API keys or other secrets.

## 5. Runtime and environment

- **Runtime (e.g. `bun 1.2.22`, `node 22.x`, `python 3.11`):**
- **Execution start (`executedAt`, UTC ISO-8601 with timezone):**
- **Wall time (`wallSeconds`):**
- **Seeds (`bootstrapSeed`, `samplingSeed`, `resamples`):**
- **Dataset cache / revisions used:**
- **Provider errors (`accounting.providerErrors`):**
- **Skipped / failed cases:**

## 6. Results and discrepancy accounting

List every suite in `manifest.json` (do not drop losses, ties, skipped, failed
or low-sample suites). The three counts must sum to the number of suites in
`manifest.suites`.

- **Suites in manifest (total):**
- **Matching suites (`matchingSuites`):**
- **Divergent suites (`divergentSuites`):**
- **Failed suites (`failedSuites`):**
- **Discrepancies reviewed (`reviewed`: true):**

For each discrepancy (required when any suite diverged or failed; add more rows
if needed):

| ID | Area / suite | Severity (`info`/`minor`/`major`/`blocking`) | Description | Expected | Observed |
| --- | --- | --- | --- | --- | --- |
| D1 | | | | | |

Compare against the published receipts:

- canonical tier ladder `v2.1.4` / `d2bcf9f`
  (`evals/tier-ladder/results/tier-comparison.json`)
- 60-query bilingual report (`evals/live-benchmark/results/live-4model-report.json`)
- 41-check conformance report (`evals/conformance/results/conformance-report.json`)
- reconciliation receipt (`evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.md`)

## 7. Failure log (required)

Record every failure, timeout, degraded step and every attempted run here. Use
an empty string only when nothing failed and this was the only attempt.

```text
(attempt 1: command, outcome, failure text)
(attempt 2: command, outcome, failure text)
```

## 8. Machine-readable `submission.json`

Replace every placeholder and write this exact object to
`submission.json` in the submission directory:

```json
{
  "schema": "cortex/reproduction-submission@1",
  "submitter": {
    "name": "<full name>",
    "affiliation": "<institution or team>",
    "contact": "<optional public-safe contact>",
    "independent": true
  },
  "gitCommit": "<40-hex commit>",
  "cortexVersion": "<e.g. 2.3.0>",
  "profile": "reproduce",
  "command": "bun run evals/credibility/src/repro-runner.ts run --profile reproduce --out .cortex/runs/reproduce",
  "manifestPath": "manifest.json",
  "manifestSha256": "<64-hex digest matching manifest.json>",
  "hardware": {
    "os": "<e.g. linux>",
    "arch": "<e.g. x64>",
    "cpuCount": 16,
    "cpuModel": "<optional>",
    "totalMemoryMb": 65536,
    "disk": "<optional public-safe description>",
    "gpu": "<optional public-safe description>"
  },
  "runtime": {
    "runtime": "<e.g. bun 1.2.22>",
    "wallSeconds": 0,
    "executedAt": "<YYYY-MM-DDTHH:MM:SS.sssZ>",
    "liveModels": true
  },
  "discrepancies": [],
  "discrepancyAccounting": {
    "reviewed": true,
    "matchingSuites": 0,
    "divergentSuites": 0,
    "failedSuites": 0
  },
  "failureLog": "",
  "notes": "<optional public-safe observations>"
}
```

Each entry added to `discrepancies` must have this shape:

```json
{
  "id": "D1",
  "area": "<suite id or area>",
  "severity": "info",
  "description": "<what differed and why>",
  "expected": "<optional>",
  "observed": "<optional>"
}
```

## 9. Checklist before publishing

- [ ] `manifest.json` passes `verifyBenchmarkManifest()` with zero errors and
      zero leaks.
- [ ] `submission.json` passes `bun run evals/reproduce/verify-submission.ts <dir> --json`
      with `ok: true`.
- [ ] `submitter.name` and `submitter.affiliation` are non-empty and
      `independent: true`; conflicts are disclosed.
- [ ] `hardware` and `runtime` fields are present and hardware matches
      `manifest.environment`.
- [ ] `manifestSha256`, `gitCommit`, `cortexVersion` and `profile` agree with
      `manifest.json`.
- [ ] `matchingSuites + divergentSuites + failedSuites` equals the number of
      suites in `manifest.suites`; every divergent or failed suite has a
      discrepancy entry.
- [ ] `failureLog` lists every failure and every attempted run.
- [ ] Every suite — wins, losses, ties, skipped, failed, low-sample warnings —
      is reported; no suite was removed because it regressed.
- [ ] Zero private hostnames, URLs, IPv4 literals, API keys, bearer tokens or
      local home paths appear in any file.
