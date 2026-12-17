# Cortex Ops Scale & Resilience Lab (`cortex/ops-scale-bench@1`)

A deterministic, zero-key, offline operational benchmark for self-hosted Cortex
deployments. It combines:

- the synthetic workload generator (`src/generator.ts`) — reproducible
  multi-scope, bilingual evidence + belief corpora with temporal updates,
  contested claims, entities/relations and a bounded probe set;
- four production resilience probes (`src/resilience.ts`) — multi-scope
  scaling, concurrent multi-writer contention, real `SIGKILL` crash/restart
  recovery and hot `VACUUM INTO` backup/restore;
- a unified CLI runner (`src/runner.ts`) that emits a verified
  `cortex/benchmark-manifest@1` (via `evals/credibility/src/manifest.ts`) plus
  Markdown/JSON operator reports.

Everything is hermetic: temp SQLite files only, no network, zero `CORTEX_*`
environment variables, and every child process is reaped and every temp
directory removed in a `finally` block.

## Presets & hardware sizing

Preset parameters are frozen in `OPS_SCALE_PRESETS` (`src/generator.ts`):

| Preset | Evidence | Beliefs | Scopes | Typical role | Suggested machine | Indicative wall time |
| --- | ---: | ---: | ---: | --- | --- | --- |
| `tiny` | 200 | 500 | 2 | CI smoke / correctness gate | any laptop, 2 cores, <1 GB free RAM, ~50 MB temp disk | seconds |
| `small` | 10,000 | 25,000 | 4 | developer workstation / small self-host | 4+ cores, 8 GB RAM, SSD | minutes |
| `medium` | 60,000 | 160,000 | 8 | Tier-D power user | 8–16 cores, 16–32 GB RAM, NVMe SSD | several minutes to tens of minutes |
| `large` | 250,000 | 650,000 | 16 | production sizing lab | documented Tier-D reference box: 16 vCPU, 64 GB RAM, NVMe SSD | tens of minutes to hours |

Sizing notes:

- `--include-resilience` builds a full hot backup and a restored copy per
  preset, so budget roughly **3× the populated database size** of temporary
  disk (source + `VACUUM INTO` snapshot + restored copy). For a ~5.4 GB store
  the hot backup/restore itself is I/O-bound: a reference power-user machine
  measured about **136.5 s** end-to-end (backup + restore); expect better on
  NVMe and slower on network/spinning disks.
- Peak RAM is dominated by the engine + deterministic embedder and is reported
  as `peakRssMb` per preset (`tiny` < 0.5 GB; `large` plan for the 64 GB
  reference box).
- Timings are wall-clock measurements on the host; dataset content is exactly
  reproducible from `(preset, seed)` via `contentSha256`.

## Exact commands

Run from the repository root.

### 1. Hermetic test gate (all resilience probes + CLI handlers)

```bash
timeout 180 bun test packages/cli/test/backup-commands.test.ts evals/ops-scale-bench/test/resilience.test.ts
```

### 2. Scale-only run (no resilience probes)

```bash
timeout 300 bun run evals/ops-scale-bench/src/runner.ts \
  --preset tiny --out .cortex/runs/ops-scale-tiny --json
```

### 3. Scale + resilience lab

```bash
timeout 900 bun run evals/ops-scale-bench/src/runner.ts \
  --preset small --include-resilience --out .cortex/runs/ops-scale-small --json
```

### 4. Multi-preset compatibility form (used by the production repro profile)

```bash
timeout 14400 bun run evals/ops-scale-bench/src/runner.ts \
  --scales 10000,60000,250000 --out .cortex/runs/ops-scale-production --json
```

`--scales` maps evidence counts to the matching frozen preset
(`200 → tiny`, `10000 → small`, `60000 → medium`, `250000 → large`).

### Runner options

| Flag | Meaning |
| --- | --- |
| `--preset <tiny\|small\|medium\|large>` | preset to run (repeatable; default `tiny`) |
| `--scales <list>` | comma-separated evidence counts or preset names |
| `--include-resilience` | run the four resilience probes after each preset build |
| `--out <dir>` | write `manifest.json`, `manifest.md`, `report.json`, `report.md` |
| `--seed <n>` | generator seed (default `42`) |
| `--k <n>` | recall result depth (default `5`) |
| `--json` | print a machine-readable summary to stdout |
| `--help` | print usage |

The runner exits non-zero if any preset audit check, recall measurement or
resilience probe fails, or if manifest verification fails.

## Output artifacts (`--out <dir>`)

- `manifest.json` — `cortex/benchmark-manifest@1` with exact dataset
  `contentSha256`, accounting (wall/ingest/query ms, RSS/db/WAL sizes in the
  report), environment, seeds, flags, suites and `manifestSha256`; verified by
  `verifyBenchmarkManifest()` before writing.
- `manifest.md` — Markdown rendering of the manifest.
- `report.json` — full operational report (per-preset build metrics, recall
  cold/warm p50/p95/p99, `stats.phases`, audit-chain timing and probe receipts).
- `report.md` — operator Markdown report (scale tables, recall/audit table,
  multi-scope latency tiers, concurrency/crash/backup-restore table + embedded
  manifest).

## The four resilience probes (`src/resilience.ts`)

1. **Multi-scope scaling (`runMultiScopeScaleProbe`)** — creates `N = 2, 8, 16`
   scopes in an in-memory SQLite engine, measures wildcard (`scopeId: "*"`) and
   subset (`scopeIds: [...]`) recall p50/p95 (plus pinned single-scope and
   cross-scope negative probes), and asserts **zero cross-scope leaks** via both
   returned-scope membership and content-scope marker consistency.
2. **Concurrent multi-writer contention (`runConcurrentWriterProbe`)** —
   Promise-concurrent write streams plus optional multi-process child `bun`
   writers against the same WAL SQLite file with `busy_timeout = 30000`.
   Reopens the database and verifies **zero lost committed records**, **zero
   `SQLITE_CORRUPT`**, `PRAGMA integrity_check = ok`, and
   `verifyAuditChain().ok === true`.
3. **Crash / restart (`runCrashRestartProbe`)** — spawns a real child `bun`
   process writing records and completing `forget({ cryptoShred: true })` calls,
   sends a real `SIGKILL` (`kill -9`) mid-flight (progress-logged commits
   identify what completed before the kill), reaps the child, reopens the same
   file-backed DB in the parent and verifies:
   - `PRAGMA integrity_check === "ok"` (WAL recovery clean),
   - every committed record before the crash survives intact,
   - every completed `forget()` remains absent and its tombstone is intact,
   - `verifyAuditChain().ok === true` (no partial audit hash chain).
4. **Hot `VACUUM INTO` backup & restore (`runBackupRestoreProbe`)** — keeps the
   source engine open and calls `ops/recovery`'s `createBackup()`; measures
   backup wall time / MB/s and `VACUUM INTO` DB bytes, verifies every manifest
   file's SHA-256 + size, restores into a fresh directory with
   `restoreBackup()`, measures restore wall time / MB/s, verifies post-restore
   `verifyAuditChain().ok === true` + `PRAGMA integrity_check`, compares
   pre/post recall ids for parity (allowing at most one k-boundary tie swap
   caused by `rebuildFromEvidence()` re-embedding), and copies the backup,
   flips one byte and asserts restore fails closed with
   `restore.checksum_failed` before creating the target.

## `cortex backup` / `cortex restore` CLI handlers

The reusable handlers live in `packages/cli/src/backup-commands.ts`
(`commandBackup(argv, io?)`, `commandRestore(argv, io?)`, and `verifyBackup`)
and wrap `@mocaos/cortex-recovery`'s hot `VACUUM INTO` backup and fail-closed
restore:

```text
cortex backup  --dir <dataDir> --out <backupDir> [--force] [--verify] [--json]
cortex restore --from <backupDir> --target <restoreDir> [--force] [--verify] [--json]
```

Both return structured `elapsedMs`, `dbBytes`, `throughputMbPerSec`,
`auditValid`, `checksumsOk` (and `integrityOk`). `restore` verifies the whole
archive (SHA-256/size of every manifest file) **and** replays the audit chain
against the manifest head hash + record counts **before** touching `--target`,
so a checksum mismatch or tampered audit manifest fails closed with zero
writes.

## Reference receipt (`tiny`, `--include-resilience`)

Indicative reference run on an x86_64 Linux host with Bun 1.2.x (timings vary
with hardware; dataset content hash is deterministic for `seed = 42`):

| Measurement | Value |
| --- | --- |
| Build (`tiny`, 200 evidence / 500 beliefs / 2 scopes) | ingest 503.7 ms, belief assert 237.0 ms |
| DB / WAL bytes | 6,287,360 B / 8,417,192 B |
| Cold / warm recall p50 / p95 | p50 26.0 ms, p95 42.8 ms |
| `verifyAuditChain()` | ok (706 audit entries), 83.6 ms |
| Multi-scope (N = 2 / 8 / 16) | wildcard p95 10.9 / 17.4 / 16.3 ms; subset p95 3.8 / 6.3 / 4.0 ms; **0 cross-scope leaks** |
| Concurrent writers | 44 expected records, **0 lost**, **0 corrupt**, audit ok |
| Crash/restart (`SIGKILL`) | 3/3 committed records survived, 3/3 forgets absent + tombstones intact, `integrity_check = ok`, audit ok, WAL 877,592 B at crash |
| Hot backup/restore | 56.3 ms backup (106.7 MB/s), 1,092.9 ms restore (5.5 MB/s incl. audit rebuild), checksums ok, audit ok, recall parity ok, tampered archive rejected |
| Manifest | `cortex/benchmark-manifest@1` verified ok (`manifestSha256` is run-specific due to timestamp) |

## Notes on isolation & cleanup

- Child workers are implemented in `src/resilience.ts` (`--writer-worker`,
  `--crash-worker`) so they reuse the same repo-resolved imports; every spawn
  has a bounded timeout, is killed with `SIGKILL` if still running, and is
  awaited/reaped in `finally`. Temp roots (`cortex-ops-*`) are removed on
  return.
- The runner cleans each preset's temp data directory after its metrics are
  collected and removes its temp work root in `finally`, keeping only the
  requested `--out` artifacts.
- Measures `verifyAuditChain()` elapsed time, DB/WAL size, peak RSS, cold/warm
  recall latency and phase aggregates from `generator.ts` (`measureRecallScale`)
  alongside the four resilience probes.
