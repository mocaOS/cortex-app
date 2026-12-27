/**
 * Production Resilience & Scale Lab (`cortex/ops-scale-bench@1` resilience).
 *
 * Four bounded, hermetic, reproducible operational probes:
 *
 *  1. `runMultiScopeScaleProbe`   — wildcard + subset + pinned recall latency
 *                                   p50/p95 across N = 2, 8, 16 scopes with a
 *                                   hard zero cross-scope leak assertion.
 *  2. `runConcurrentWriterProbe`  — Promise-concurrent write streams plus
 *                                   multi-process Bun writers against the same
 *                                   WAL SQLite file (`busy_timeout`), proving
 *                                   zero lost commits, zero SQLITE_CORRUPT and
 *                                   a valid audit chain.
 *  3. `runCrashRestartProbe`      — real `bun` child processes writing +
 *                                   `forget({ cryptoShred: true })`, killed with
 *                                   a real `SIGKILL` (`kill -9`) mid-flight,
 *                                   then reopened in the parent: WAL integrity,
 *                                   committed-record survival, tombstone
 *                                   absence and intact audit hash chain.
 *  4. `runBackupRestoreProbe`     — hot `VACUUM INTO` backup via
 *                                   `@mocaos/cortex-recovery`, manifest
 *                                   checksum verification, restore timing,
 *                                   post-restore audit chain, recall parity and
 *                                   fail-closed tampered-archive rejection.
 *
 * Every probe is deterministically seeded, uses only temp SQLite files and
 * reaps every child process + removes every temp directory it creates in a
 * `finally` block. Zero `CORTEX_*` environment variables are read.
 *
 * Child-process worker entry points live at the bottom of this file
 * (`--writer-worker`, `--crash-worker`) so child Bun processes reuse the exact
 * same module and repo-resolved imports.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALL_SCOPES_WILDCARD,
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type RecallRequest,
} from "@mocaos/cortex-core";
import {
  createBackup,
  manifestDigest,
  readBackupManifest,
  restoreBackup,
  seedDemoData,
  sha256File,
  type BackupCounts,
} from "@mocaos/cortex-recovery";

export const RESILIENCE_SEED = 42;

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export interface ProbeCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

function recordCheck(checks: ProbeCheck[], name: string, ok: boolean, detail?: string): void {
  checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
}

function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function latencySummary(samples: readonly number[]): { p50Ms: number; p95Ms: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
  };
}

function throughputMbPerSec(bytes: number, elapsedMs: number): number {
  if (!(elapsedMs > 0) || !(bytes > 0)) return 0;
  return round(bytes / (1024 * 1024) / (elapsedMs / 1000), 3);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fileSizeBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function sqliteIntegrityCheck(engine: CortexEngine): { ok: boolean; detail: string } {
  try {
    const rows = engine.db
      .prepare("PRAGMA integrity_check")
      .all<{ integrity_check?: string }>();
    const values = rows.map((row) => row.integrity_check ?? "");
    return { ok: values.length === 1 && values[0] === "ok", detail: values.join("; ") };
  } catch (error) {
    return { ok: false, detail: errorMessage(error) };
  }
}

// ---------------------------------------------------------------------------
// Child process plumbing
// ---------------------------------------------------------------------------

const SELF_SCRIPT = fileURLToPath(import.meta.url);

interface WorkerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

interface SpawnedWorker {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  done: Promise<WorkerExit>;
  kill: (signal?: NodeJS.Signals) => void;
  isRunning: () => boolean;
}

function spawnBunWorker(args: string[], timeoutMs: number): SpawnedWorker {
  const child = spawn(process.execPath, [SELF_SCRIPT, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  let resolveDone!: (exit: WorkerExit) => void;
  const done = new Promise<WorkerExit>((resolvePromise) => {
    resolveDone = resolvePromise;
  });
  const settle = (exit: WorkerExit): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveDone(exit);
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  child.on("error", (error: Error) => {
    stderr += `\nspawn error: ${error.message}`;
    settle({ code: null, signal: null, timedOut });
  });
  child.on("close", (code, signal) => {
    settle({ code, signal, timedOut });
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }, timeoutMs);
  timer.unref?.();

  const isRunning = (): boolean => child.exitCode === null && child.signalCode === null;
  return {
    child,
    stdout: () => stdout,
    stderr: () => stderr,
    done,
    kill: (signal: NodeJS.Signals = "SIGKILL") => {
      if (!isRunning()) return;
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    },
    isRunning,
  };
}

async function safeReap(worker: SpawnedWorker | undefined): Promise<void> {
  if (!worker) return;
  if (worker.isRunning()) worker.kill("SIGKILL");
  await Promise.race([worker.done.then(() => undefined), sleep(2_000).then(() => undefined)]);
}

function lastJsonLine(text: string): Record<string, unknown> | undefined {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] as string;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

function parseWorkerFlags(args: string[]): { values: Map<string, string>; flags: Set<string> } {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as string;
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(name, next);
      index += 1;
    } else {
      flags.add(name);
    }
  }
  return { values, flags };
}

function readPrincipalFile(path: string): PrincipalKeypair {
  const parsed = JSON.parse(readFileSync(path, "utf8")) as PrincipalKeypair;
  if (!parsed || typeof parsed.principalId !== "string") {
    throw new Error(`invalid principal file ${path}`);
  }
  return parsed;
}

function concurrentEvidenceId(prefix: string, ordinal: number): string {
  return `conc_${prefix}_${ordinal}`;
}

function concurrentContent(prefix: string, ordinal: number): string {
  return `Concurrent writer ${prefix} record ${ordinal} token conc_${prefix}_${ordinal} WAL contention proof.`;
}

function crashKeepId(ordinal: number): string {
  return `crash_keep_${ordinal}`;
}

function crashKeepToken(ordinal: number): string {
  return `tokencrashkeep${ordinal}`;
}

function crashKeepContent(ordinal: number): string {
  return `Crash drill durable record ${ordinal} ${crashKeepToken(ordinal)} survives SIGKILL intact.`;
}

function crashForgetId(ordinal: number): string {
  return `crash_forget_${ordinal}`;
}

function crashForgetToken(ordinal: number): string {
  return `tokencrashforget${ordinal}`;
}

function crashForgetContent(ordinal: number): string {
  return `Crash drill forgotten record ${ordinal} ${crashForgetToken(ordinal)} must stay deleted.`;
}

async function writerWorkerMain(args: string[]): Promise<void> {
  const { values } = parseWorkerFlags(args);
  const dbPath = values.get("db");
  const identityPath = values.get("identity");
  const scopeId = values.get("scope");
  const prefix = values.get("prefix") ?? "w";
  const records = Number(values.get("records") ?? "0");
  if (!dbPath || !identityPath || !scopeId) {
    throw new Error("writer worker requires --db --identity --scope");
  }
  const signer = readPrincipalFile(identityPath);
  let engine: CortexEngine | undefined;
  try {
    for (let attempt = 0; attempt < 8 && !engine; attempt += 1) {
      try {
        engine = new CortexEngine({ dbPath });
      } catch (error) {
        const msg = errorMessage(error);
        if (
          /SQLITE_BUSY|SQLITE_SCHEMA|database is locked|database schema has changed/iu.test(msg) &&
          attempt < 7
        ) {
          await sleep(40 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
    if (!engine) throw new Error(`writer ${prefix} could not open ${dbPath}`);
    engine.db.exec("PRAGMA busy_timeout = 30000");
    if (!engine.getPrincipal(signer.principalId)) engine.registerPrincipal(signer);
    if (!engine.getScope(scopeId)) {
      engine.createScope({ id: scopeId, name: "Concurrent Writers", kind: "team" }, signer);
    }
    const committedIds: string[] = [];
    for (let ordinal = 0; ordinal < records; ordinal += 1) {
      const evidenceId = concurrentEvidenceId(prefix, ordinal);
      const content = concurrentContent(prefix, ordinal);
      let committed = false;
      let lastError = "";
      for (let attempt = 0; attempt < 8 && !committed; attempt += 1) {
        try {
          const record = await engine.recordEvidence(
            {
              scopeId,
              content,
              sourceUri: `bench://concurrent/${prefix}/${ordinal}`,
              sourceClass: "bench",
              cryptoShred: false,
              evidenceId,
            },
            signer,
          );
          committedIds.push(record.id);
          committed = true;
        } catch (error) {
          lastError = errorMessage(error);
          if (/SQLITE_BUSY|database is locked/iu.test(lastError) && attempt < 7) {
            await sleep(40 * (attempt + 1));
            continue;
          }
          throw error;
        }
      }
      if (!committed) throw new Error(`writer ${prefix} failed record ${ordinal}: ${lastError}`);
    }
    process.stdout.write(
      `${JSON.stringify({ ok: true, worker: prefix, committedIds })}\n`,
    );
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, worker: prefix, error: errorMessage(error) })}\n`,
    );
    process.exitCode = 1;
  } finally {
    engine?.close();
  }
}

async function crashWorkerMain(args: string[]): Promise<void> {
  const { values } = parseWorkerFlags(args);
  const dbPath = values.get("db");
  const identityPath = values.get("identity");
  const scopeId = values.get("scope");
  const progressPath = values.get("progress");
  const maxWrites = Number(values.get("max-writes") ?? "1000");
  if (!dbPath || !identityPath || !scopeId || !progressPath) {
    throw new Error("crash worker requires --db --identity --scope --progress");
  }
  const signer = readPrincipalFile(identityPath);
  const engine = new CortexEngine({ dbPath });
  const fd = openSync(progressPath, "a", 0o600);
  const appendProgress = (entry: Record<string, unknown>): void => {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  };
  try {
    engine.db.exec("PRAGMA busy_timeout = 30000");
    if (!engine.getPrincipal(signer.principalId)) engine.registerPrincipal(signer);
    if (!engine.getScope(scopeId)) {
      engine.createScope({ id: scopeId, name: "Crash Drill", kind: "team" }, signer);
    }
    for (let ordinal = 0; ordinal < maxWrites; ordinal += 1) {
      const keepId = crashKeepId(ordinal);
      const keepContent = crashKeepContent(ordinal);
      await engine.recordEvidence(
        {
          scopeId,
          content: keepContent,
          sourceUri: `bench://crash/keep/${ordinal}`,
          sourceClass: "bench",
          cryptoShred: false,
          evidenceId: keepId,
        },
        signer,
      );
      appendProgress({
        type: "write",
        id: keepId,
        token: crashKeepToken(ordinal),
        content: keepContent,
      });

      const forgetId = crashForgetId(ordinal);
      const forgetContent = crashForgetContent(ordinal);
      await engine.recordEvidence(
        {
          scopeId,
          content: forgetContent,
          sourceUri: `bench://crash/forget/${ordinal}`,
          sourceClass: "bench",
          cryptoShred: false,
          evidenceId: forgetId,
        },
        signer,
      );
      engine.forget(
        {
          scopeId,
          evidenceId: forgetId,
          reason: "crash drill forget",
          cryptoShred: true,
        },
        signer,
      );
      appendProgress({
        type: "forget",
        id: forgetId,
        token: crashForgetToken(ordinal),
      });
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
    engine.close();
  }
}

// ---------------------------------------------------------------------------
// Probe A — Multi-scope scaling (N = 2, 8, 16)
// ---------------------------------------------------------------------------

export interface MultiScopeScaleOptions {
  scopeCounts?: readonly number[];
  recordsPerScope?: number;
  k?: number;
}

export interface MultiScopeTierMetrics {
  scopeCount: number;
  records: number;
  wildcardQueries: number;
  wildcardP50Ms: number;
  wildcardP95Ms: number;
  wildcardHits: number;
  subsetQueries: number;
  subsetP50Ms: number;
  subsetP95Ms: number;
  subsetHits: number;
  pinnedQueries: number;
  pinnedP50Ms: number;
  pinnedP95Ms: number;
  pinnedHits: number;
  negativeQueries: number;
  crossScopeLeaks: number;
}

export interface MultiScopeScaleResult {
  ok: boolean;
  seed: number;
  k: number;
  tiers: MultiScopeTierMetrics[];
  totalCrossScopeLeaks: number;
  elapsedMs: number;
  errors: string[];
  checks: ProbeCheck[];
}

const DEFAULT_SCOPE_TIERS: readonly number[] = [2, 8, 16];

function scopeIndexFromId(scopeId: string): number | undefined {
  const match = /^scope:scale-(\d+)$/u.exec(scopeId);
  if (!match) return undefined;
  return Number(match[1]);
}

function markerScopeIndex(content: string): number | undefined {
  const match = /scopemarkerb?(\d+)/u.exec(content);
  if (!match) return undefined;
  return Number(match[1]);
}

export async function runMultiScopeScaleProbe(
  options: MultiScopeScaleOptions = {},
): Promise<MultiScopeScaleResult> {
  const startedAt = performance.now();
  const scopeCounts = options.scopeCounts ?? DEFAULT_SCOPE_TIERS;
  const recordsPerScope = Math.max(2, Math.floor(options.recordsPerScope ?? 4));
  const k = Math.max(1, Math.floor(options.k ?? 5));
  const seed = RESILIENCE_SEED;
  const tiers: MultiScopeTierMetrics[] = [];
  const checks: ProbeCheck[] = [];
  const errors: string[] = [];
  let totalCrossScopeLeaks = 0;

  for (const rawScopeCount of scopeCounts) {
    const scopeCount = Math.max(1, Math.floor(rawScopeCount));
    const engine = new CortexEngine({ dbPath: ":memory:" });
    try {
      engine.db.exec("PRAGMA busy_timeout = 30000");
      const signer = generateKeypair(`human:multi-scope-${scopeCount}`, "human");
      engine.registerPrincipal(signer);
      const scopeIds: string[] = [];
      for (let scopeIndex = 0; scopeIndex < scopeCount; scopeIndex += 1) {
        const scopeId = `scope:scale-${scopeIndex}`;
        scopeIds.push(scopeId);
        engine.createScope(
          { id: scopeId, name: `Scale ${scopeIndex}`, kind: "team" },
          signer,
        );
      }
      const scopeIndexById = new Map<string, number>();
      scopeIds.forEach((scopeId, index) => scopeIndexById.set(scopeId, index));

      for (let scopeIndex = 0; scopeIndex < scopeCount; scopeIndex += 1) {
        const scopeId = scopeIds[scopeIndex] as string;
        let firstEvidenceId = "";
        for (let ordinal = 0; ordinal < recordsPerScope; ordinal += 1) {
          const token = `scopemarker${scopeIndex}x${ordinal}`;
          const evidenceId = `ms_${scopeIndex}_${ordinal}`;
          if (ordinal === 0) firstEvidenceId = evidenceId;
          const content =
            `Scope ${scopeIndex} record ${ordinal} ${token} describes the reliability runbook ` +
            `for service scope ${scopeIndex} cadence ${ordinal + 1}.`;
          await engine.recordEvidence(
            {
              scopeId,
              content,
              sourceUri: `bench://multi-scope/${scopeIndex}/${ordinal}`,
              sourceClass: "bench",
              cryptoShred: false,
              evidenceId,
            },
            signer,
          );
        }
        await engine.assertBelief(
          {
            scopeId,
            operation: "add",
            kind: "fact",
            claimKey: `bench.scale.scope${scopeIndex}.ownership`,
            content: `Belief marker scopemarkerb${scopeIndex} assigns ownership of scope ${scopeIndex} to team ${scopeIndex}.`,
            derivedFrom: [firstEvidenceId],
          },
          signer,
        );
      }

      const wildcardLatencies: number[] = [];
      const subsetLatencies: number[] = [];
      const pinnedLatencies: number[] = [];
      let wildcardHits = 0;
      let subsetHits = 0;
      let pinnedHits = 0;
      let negativeQueries = 0;
      let tierLeaks = 0;

      const inspectItems = (
        items: ReadonlyArray<{ scopeId: string; content: string }>,
        allowedScopeIndices: ReadonlySet<number>,
        targetIndex: number,
        queryToken: string,
      ): { leaks: number; hit: boolean } => {
        let leaks = 0;
        let hit = false;
        for (const item of items) {
          const itemScopeIndex = scopeIndexById.get(item.scopeId);
          const markerIndex = markerScopeIndex(item.content);
          if (itemScopeIndex === undefined || !allowedScopeIndices.has(itemScopeIndex)) {
            leaks += 1;
            continue;
          }
          if (markerIndex !== undefined && markerIndex !== itemScopeIndex) {
            leaks += 1;
            continue;
          }
          if (!allowedScopeIndices.has(targetIndex) && item.content.includes(`scopemarker${targetIndex}`)) {
            leaks += 1;
            continue;
          }
          if (item.content.includes(queryToken)) hit = true;
        }
        return { leaks, hit };
      };

      const recallTimed = async (
        request: RecallRequest,
      ): Promise<{ items: Array<{ scopeId: string; content: string }>; ms: number }> => {
        const start = performance.now();
        const response = await engine.recall(request);
        const ms = Math.max(0, performance.now() - start);
        return { items: response.items, ms };
      };

      const allIndices = new Set<number>(
        scopeIds.map((_, index) => index),
      );

      for (let targetIndex = 0; targetIndex < scopeCount; targetIndex += 1) {
        const ordinal = targetIndex % recordsPerScope;
        const token = `scopemarker${targetIndex}x${ordinal}`;
        const targetScopeId = scopeIds[targetIndex] as string;

        // Wildcard recall across every scope.
        const wildcard = await recallTimed({
          scopeId: ALL_SCOPES_WILDCARD,
          query: token,
          k,
        });
        wildcardLatencies.push(wildcard.ms);
        const wildcardResult = inspectItems(wildcard.items, allIndices, targetIndex, token);
        tierLeaks += wildcardResult.leaks;
        if (wildcardResult.hit) wildcardHits += 1;

        // Explicit subset recall: target + next scope.
        const subsetIndices =
          scopeCount === 1
            ? new Set<number>([targetIndex])
            : new Set<number>([targetIndex, (targetIndex + 1) % scopeCount]);
        const subsetScopeIds = [...subsetIndices].map((index) => scopeIds[index] as string);
        const subset = await recallTimed({
          scopeIds: subsetScopeIds,
          query: token,
          k,
        });
        subsetLatencies.push(subset.ms);
        const subsetResult = inspectItems(subset.items, subsetIndices, targetIndex, token);
        tierLeaks += subsetResult.leaks;
        if (subsetResult.hit) subsetHits += 1;

        // Pinned single-scope recall.
        const pinned = await recallTimed({ scopeId: targetScopeId, query: token, k });
        pinnedLatencies.push(pinned.ms);
        const pinnedResult = inspectItems(
          pinned.items,
          new Set<number>([targetIndex]),
          targetIndex,
          token,
        );
        tierLeaks += pinnedResult.leaks;
        if (pinnedResult.hit) pinnedHits += 1;

        // Cross-scope negative: target's token pinned to a different scope.
        const wrongIndex = (targetIndex + 1) % scopeCount;
        const wrongScopeId = scopeIds[wrongIndex] as string;
        const negative = await recallTimed({
          scopeId: wrongScopeId,
          query: token,
          k,
        });
        negativeQueries += 1;
        const negativeResult = inspectItems(
          negative.items,
          new Set<number>([wrongIndex]),
          targetIndex,
          token,
        );
        tierLeaks += negativeResult.leaks;
      }

      const wildcardSummary = latencySummary(wildcardLatencies);
      const subsetSummary = latencySummary(subsetLatencies);
      const pinnedSummary = latencySummary(pinnedLatencies);
      const tier: MultiScopeTierMetrics = {
        scopeCount,
        records: scopeCount * (recordsPerScope + 1),
        wildcardQueries: wildcardLatencies.length,
        wildcardP50Ms: wildcardSummary.p50Ms,
        wildcardP95Ms: wildcardSummary.p95Ms,
        wildcardHits,
        subsetQueries: subsetLatencies.length,
        subsetP50Ms: subsetSummary.p50Ms,
        subsetP95Ms: subsetSummary.p95Ms,
        subsetHits,
        pinnedQueries: pinnedLatencies.length,
        pinnedP50Ms: pinnedSummary.p50Ms,
        pinnedP95Ms: pinnedSummary.p95Ms,
        pinnedHits,
        negativeQueries,
        crossScopeLeaks: tierLeaks,
      };
      tiers.push(tier);
      totalCrossScopeLeaks += tierLeaks;
      recordCheck(
        checks,
        `multi_scope_${scopeCount}_zero_cross_scope_leaks`,
        tierLeaks === 0,
        `${tierLeaks} leaks across ${wildcardLatencies.length + subsetLatencies.length + pinnedLatencies.length + negativeQueries} queries`,
      );
    } catch (error) {
      const message = `scopeCount=${scopeCount}: ${errorMessage(error)}`;
      errors.push(message);
      recordCheck(checks, `multi_scope_${scopeCount}_completed`, false, message);
    } finally {
      try {
        engine.close();
      } catch {
        /* already closed */
      }
    }
  }

  const elapsedMs = round(performance.now() - startedAt);
  const ok =
    errors.length === 0 &&
    tiers.length === scopeCounts.length &&
    totalCrossScopeLeaks === 0 &&
    checks.every((check) => check.ok);
  return {
    ok,
    seed,
    k,
    tiers,
    totalCrossScopeLeaks,
    elapsedMs,
    errors,
    checks,
  };
}

// ---------------------------------------------------------------------------
// Probe B — Concurrent multi-writer contention
// ---------------------------------------------------------------------------

export interface ConcurrentWriterOptions {
  root?: string;
  streams?: number;
  recordsPerStream?: number;
  processWriters?: number;
  recordsPerProcess?: number;
  workerTimeoutMs?: number;
}

export interface ConcurrentWriterResult {
  ok: boolean;
  root: string;
  disposableRoot: boolean;
  streams: number;
  recordsPerStream: number;
  inProcessCommitted: number;
  inProcessErrors: string[];
  processWriters: number;
  recordsPerProcess: number;
  processCommitted: number;
  processWorkerErrors: string[];
  totalExpectedRecords: number;
  totalVerifiedRecords: number;
  lostCommittedRecords: number;
  corruptErrors: number;
  auditChainOk: boolean;
  integrityOk: boolean;
  integrityDetail: string;
  elapsedMs: number;
  checks: ProbeCheck[];
}

const CORRUPT_RE = /SQLITE_CORRUPT|database disk image is malformed/iu;

export async function runConcurrentWriterProbe(
  options: ConcurrentWriterOptions = {},
): Promise<ConcurrentWriterResult> {
  const startedAt = performance.now();
  const streams = Math.max(1, Math.floor(options.streams ?? 4));
  const recordsPerStream = Math.max(1, Math.floor(options.recordsPerStream ?? 8));
  const processWriters = Math.max(0, Math.floor(options.processWriters ?? 2));
  const recordsPerProcess = Math.max(1, Math.floor(options.recordsPerProcess ?? 6));
  const workerTimeoutMs = Math.max(1_000, Math.floor(options.workerTimeoutMs ?? 30_000));
  const disposableRoot = options.root === undefined;
  const root = options.root ? resolve(options.root) : mkdtempSync(join(tmpdir(), "cortex-ops-concurrent-"));
  if (options.root) mkdirSync(root, { recursive: true, mode: 0o700 });
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "cortex.db");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const scopeId = "scope:concurrent-writers";
  const checks: ProbeCheck[] = [];
  const errors: string[] = [];
  let corruptErrors = 0;
  let auditChainOk = false;
  let integrityOk = false;
  let integrityDetail = "";
  let inProcessCommitted = 0;
  const inProcessErrors: string[] = [];
  let processCommitted = 0;
  const processWorkerErrors: string[] = [];
  let totalVerifiedRecords = 0;
  const workers: SpawnedWorker[] = [];
  const expected = new Map<string, string>();

  try {
    const signer = generateKeypair("human:concurrent-writer", "human");
    const bootstrap = new CortexEngine({ dbPath });
    try {
      bootstrap.db.exec("PRAGMA busy_timeout = 30000");
      bootstrap.registerPrincipal(signer);
      bootstrap.createScope({ id: scopeId, name: "Concurrent Writers", kind: "team" }, signer);

      // Promise-concurrent write streams against the same engine connection.
      const inProcessCommittedIds: string[] = [];
      await Promise.all(
        Array.from({ length: streams }, async (_, streamIndex) => {
          const prefix = `in${streamIndex}`;
          for (let ordinal = 0; ordinal < recordsPerStream; ordinal += 1) {
            const evidenceId = concurrentEvidenceId(prefix, ordinal);
            const content = concurrentContent(prefix, ordinal);
            expected.set(evidenceId, content);
            try {
              const record = await bootstrap.recordEvidence(
                {
                  scopeId,
                  content,
                  sourceUri: `bench://concurrent/${prefix}/${ordinal}`,
                  sourceClass: "bench",
                  cryptoShred: false,
                  evidenceId,
                },
                signer,
              );
              inProcessCommittedIds.push(record.id);
            } catch (error) {
              const message = `stream ${prefix} record ${ordinal}: ${errorMessage(error)}`;
              inProcessErrors.push(message);
              if (CORRUPT_RE.test(message)) corruptErrors += 1;
            }
          }
        }),
      );
      inProcessCommitted = inProcessCommittedIds.length;
      recordCheck(
        checks,
        "in_process_streams_committed",
        inProcessErrors.length === 0 && inProcessCommitted === streams * recordsPerStream,
        `${inProcessCommitted}/${streams * recordsPerStream} committed, ${inProcessErrors.length} errors`,
      );
    } finally {
      bootstrap.close();
    }

    // Multi-process Bun writers against the same WAL SQLite file.
    if (processWriters > 0) {
      const identityPath = join(root, "writer-identity.json");
      writeFileSync(identityPath, `${JSON.stringify(signer, null, 2)}\n`, { mode: 0o600 });
      for (let writerIndex = 0; writerIndex < processWriters; writerIndex += 1) {
        const prefix = `proc${writerIndex}`;
        for (let ordinal = 0; ordinal < recordsPerProcess; ordinal += 1) {
          expected.set(
            concurrentEvidenceId(prefix, ordinal),
            concurrentContent(prefix, ordinal),
          );
        }
        workers.push(
          spawnBunWorker(
            [
              "--writer-worker",
              "--db",
              dbPath,
              "--identity",
              identityPath,
              "--scope",
              scopeId,
              "--prefix",
              prefix,
              "--records",
              String(recordsPerProcess),
            ],
            workerTimeoutMs,
          ),
        );
      }
      const exits = await Promise.all(workers.map((worker) => worker.done));
      for (let writerIndex = 0; writerIndex < workers.length; writerIndex += 1) {
        const worker = workers[writerIndex] as SpawnedWorker;
        const exit = exits[writerIndex];
        const combined = `${worker.stdout()}\n${worker.stderr()}`;
        if (CORRUPT_RE.test(combined)) corruptErrors += 1;
        const parsed = lastJsonLine(worker.stdout());
        const committedIds = Array.isArray(parsed?.["committedIds"])
          ? (parsed?.["committedIds"] as unknown[]).filter(
              (value): value is string => typeof value === "string",
            )
          : [];
        processCommitted += committedIds.length;
        const failed =
          exit === undefined ||
          exit.timedOut ||
          exit.code !== 0 ||
          parsed?.["ok"] !== true ||
          committedIds.length !== recordsPerProcess;
        if (failed) {
          const stderrSnippet = worker.stderr().trim().slice(0, 300);
          const reason =
            typeof parsed?.["error"] === "string"
              ? (parsed["error"] as string)
              : exit?.timedOut
                ? "worker timed out"
                : `exit code ${String(exit?.code)} signal ${String(exit?.signal)}${stderrSnippet ? ` (${stderrSnippet})` : ""}`;
          processWorkerErrors.push(`proc${writerIndex}: ${reason}`);
        }
      }
      recordCheck(
        checks,
        "multi_process_writers_committed",
        processWorkerErrors.length === 0 &&
          processCommitted === processWriters * recordsPerProcess,
        `${processCommitted}/${processWriters * recordsPerProcess} committed, ${processWorkerErrors.length} worker errors`,
      );
    }

    // Reopen the shared WAL database and verify every committed record.
    const verifier = new CortexEngine({ dbPath });
    try {
      verifier.db.exec("PRAGMA busy_timeout = 30000");
      const integrity = sqliteIntegrityCheck(verifier);
      integrityOk = integrity.ok;
      integrityDetail = integrity.detail;
      const chain = verifier.verifyAuditChain();
      auditChainOk = chain.ok;
      let found = 0;
      for (const [evidenceId, content] of expected) {
        const record = verifier.getEvidence(evidenceId);
        if (record && record.status === "active" && record.content === content) {
          found += 1;
        }
      }
      totalVerifiedRecords = found;
    } finally {
      verifier.close();
    }
  } catch (error) {
    errors.push(errorMessage(error));
  } finally {
    for (const worker of workers) await safeReap(worker);
    if (disposableRoot) rmSync(root, { recursive: true, force: true });
  }

  const totalExpectedRecords = expected.size;
  const lostCommittedRecords = Math.max(0, totalExpectedRecords - totalVerifiedRecords);
  recordCheck(
    checks,
    "zero_lost_committed_records",
    lostCommittedRecords === 0 && totalExpectedRecords > 0,
    `${totalVerifiedRecords}/${totalExpectedRecords} records verified`,
  );
  recordCheck(checks, "zero_sqlite_corrupt", corruptErrors === 0, `${corruptErrors} corrupt errors`);
  recordCheck(checks, "audit_chain_ok", auditChainOk, `ok=${auditChainOk}`);
  recordCheck(checks, "sqlite_integrity_ok", integrityOk, integrityDetail);
  recordCheck(checks, "no_unexpected_errors", errors.length === 0, errors.join("; "));

  const elapsedMs = round(performance.now() - startedAt);
  const ok =
    errors.length === 0 &&
    inProcessErrors.length === 0 &&
    processWorkerErrors.length === 0 &&
    lostCommittedRecords === 0 &&
    corruptErrors === 0 &&
    auditChainOk &&
    integrityOk &&
    totalExpectedRecords > 0 &&
    checks.every((check) => check.ok);

  return {
    ok,
    root,
    disposableRoot,
    streams,
    recordsPerStream,
    inProcessCommitted,
    inProcessErrors,
    processWriters,
    recordsPerProcess,
    processCommitted,
    processWorkerErrors,
    totalExpectedRecords,
    totalVerifiedRecords,
    lostCommittedRecords,
    corruptErrors,
    auditChainOk,
    integrityOk,
    integrityDetail,
    elapsedMs,
    checks,
  };
}

// ---------------------------------------------------------------------------
// Probe C — Crash / restart (`SIGKILL`) recovery
// ---------------------------------------------------------------------------

export interface CrashRestartOptions {
  root?: string;
  minCommittedBeforeKill?: number;
  minForgottenBeforeKill?: number;
  maxWrites?: number;
  timeoutMs?: number;
}

export interface CrashRestartResult {
  ok: boolean;
  root: string;
  disposableRoot: boolean;
  killedBySigkill: boolean;
  killSignal: string | null;
  killTimedOut: boolean;
  committedBeforeKill: number;
  forgottenBeforeKill: number;
  committedSurvived: number;
  forgottenAbsent: number;
  tombstonesIntact: number;
  walBytesAtCrash: number;
  dbBytesAtCrash: number;
  integrityOk: boolean;
  integrityDetail: string;
  auditChainOk: boolean;
  auditFailures: string[];
  elapsedMs: number;
  checks: ProbeCheck[];
}

interface CrashProgressEntry {
  type?: string;
  id?: string;
  token?: string;
  content?: string;
}

function readCrashProgress(path: string): {
  keep: Map<string, CrashProgressEntry>;
  forgotten: Map<string, CrashProgressEntry>;
} {
  const keep = new Map<string, CrashProgressEntry>();
  const forgotten = new Map<string, CrashProgressEntry>();
  if (!existsSync(path)) return { keep, forgotten };
  const text = readFileSync(path, "utf8");
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: CrashProgressEntry;
    try {
      parsed = JSON.parse(line) as CrashProgressEntry;
    } catch {
      continue;
    }
    if (typeof parsed.id !== "string") continue;
    if (parsed.type === "write") keep.set(parsed.id, parsed);
    else if (parsed.type === "forget") forgotten.set(parsed.id, parsed);
  }
  return { keep, forgotten };
}

export async function runCrashRestartProbe(
  options: CrashRestartOptions = {},
): Promise<CrashRestartResult> {
  const startedAt = performance.now();
  const minCommitted = Math.max(1, Math.floor(options.minCommittedBeforeKill ?? 3));
  const minForgotten = Math.max(1, Math.floor(options.minForgottenBeforeKill ?? 2));
  const maxWrites = Math.max(
    minCommitted + 10,
    Math.floor(options.maxWrites ?? 1_000),
  );
  const timeoutMs = Math.max(2_000, Math.floor(options.timeoutMs ?? 20_000));
  const disposableRoot = options.root === undefined;
  const root = options.root ? resolve(options.root) : mkdtempSync(join(tmpdir(), "cortex-ops-crash-"));
  if (options.root) mkdirSync(root, { recursive: true, mode: 0o700 });
  const dataDir = join(root, "data");
  const dbPath = join(dataDir, "cortex.db");
  const identityPath = join(root, "crash-identity.json");
  const progressPath = join(root, "crash-progress.jsonl");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const scopeId = "scope:crash-drill";
  const checks: ProbeCheck[] = [];
  let worker: SpawnedWorker | undefined;
  let killedBySigkill = false;
  let killSignal: string | null = null;
  let killTimedOut = false;
  let committedBeforeKill = 0;
  let forgottenBeforeKill = 0;
  let committedSurvived = 0;
  let forgottenAbsent = 0;
  let tombstonesIntact = 0;
  let walBytesAtCrash = 0;
  let dbBytesAtCrash = 0;
  let integrityOk = false;
  let integrityDetail = "";
  let auditChainOk = false;
  let auditFailures: string[] = [];

  try {
    const signer = generateKeypair("human:crash-drill", "human");
    const bootstrap = new CortexEngine({ dbPath });
    try {
      bootstrap.db.exec("PRAGMA busy_timeout = 30000");
      bootstrap.registerPrincipal(signer);
      bootstrap.createScope({ id: scopeId, name: "Crash Drill", kind: "team" }, signer);
    } finally {
      bootstrap.close();
    }
    writeFileSync(identityPath, `${JSON.stringify(signer, null, 2)}\n`, { mode: 0o600 });

    worker = spawnBunWorker(
      [
        "--crash-worker",
        "--db",
        dbPath,
        "--identity",
        identityPath,
        "--scope",
        scopeId,
        "--progress",
        progressPath,
        "--max-writes",
        String(maxWrites),
      ],
      timeoutMs,
    );

    const deadline = Date.now() + timeoutMs;
    let reached = false;
    let exitedEarly = false;
    let exitRecord: WorkerExit | undefined;
    const donePromise = worker.done.then((exit) => {
      exitRecord = exit;
      return exit;
    });
    while (Date.now() < deadline) {
      const progress = readCrashProgress(progressPath);
      if (
        progress.keep.size >= minCommitted &&
        progress.forgotten.size >= minForgotten
      ) {
        reached = true;
        break;
      }
      if (!worker.isRunning()) {
        exitedEarly = true;
        break;
      }
      await sleep(5);
    }
    if (reached) {
      worker.kill("SIGKILL");
    } else if (worker.isRunning()) {
      worker.kill("SIGKILL");
    }
    const exit = await Promise.race([
      donePromise,
      sleep(4_000).then(() => exitRecord ?? { code: null, signal: null, timedOut: true }),
    ]);
    killSignal = exit.signal;
    killTimedOut = exit.timedOut;
    killedBySigkill = exit.signal === "SIGKILL";
    recordCheck(
      checks,
      "killed_mid_flight_with_sigkill",
      reached && killedBySigkill && !exitedEarly,
      `reached=${reached} exitedEarly=${exitedEarly} signal=${String(exit.signal)}`,
    );

    const finalProgress = readCrashProgress(progressPath);
    committedBeforeKill = finalProgress.keep.size;
    forgottenBeforeKill = finalProgress.forgotten.size;
    recordCheck(
      checks,
      "progress_recorded_before_kill",
      committedBeforeKill >= minCommitted && forgottenBeforeKill >= minForgotten,
      `committed=${committedBeforeKill} forgotten=${forgottenBeforeKill} (min ${minCommitted}/${minForgotten})`,
    );

    walBytesAtCrash = fileSizeBytes(`${dbPath}-wal`);
    dbBytesAtCrash = fileSizeBytes(dbPath);

    const engine = new CortexEngine({ dbPath });
    try {
      engine.db.exec("PRAGMA busy_timeout = 30000");
      const integrity = sqliteIntegrityCheck(engine);
      integrityOk = integrity.ok;
      integrityDetail = integrity.detail;
      recordCheck(checks, "wal_integrity_ok", integrityOk, integrityDetail);

      const chain = engine.verifyAuditChain();
      auditChainOk = chain.ok;
      auditFailures = chain.failures;
      recordCheck(
        checks,
        "audit_chain_ok_after_crash",
        auditChainOk,
        auditChainOk
          ? `head=${chain.headHash.slice(0, 12)} entries=${chain.auditEntries}`
          : chain.failures.join("; "),
      );

      for (const [evidenceId, entry] of finalProgress.keep) {
        const record = engine.getEvidence(evidenceId);
        const expectedContent = typeof entry.content === "string" ? entry.content : undefined;
        const intact =
          record !== undefined &&
          record.status === "active" &&
          record.content !== null &&
          (expectedContent === undefined || record.content === expectedContent);
        if (intact) committedSurvived += 1;
      }
      recordCheck(
        checks,
        "committed_records_survived",
        committedBeforeKill > 0 && committedSurvived === committedBeforeKill,
        `${committedSurvived}/${committedBeforeKill} committed records intact`,
      );

      const tombstoneStmt = engine.db.prepare(
        "SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ? AND target_id = ?",
      );
      for (const [evidenceId] of finalProgress.forgotten) {
        const record = engine.getEvidence(evidenceId);
        const absent =
          record === undefined || (record.status === "retracted" && record.content === null);
        const tombstoneRow = tombstoneStmt.get<{ n?: number }>(scopeId, evidenceId);
        const hasTombstone = Number(tombstoneRow?.n ?? 0) > 0;
        if (absent) forgottenAbsent += 1;
        if (hasTombstone) tombstonesIntact += 1;
      }
      recordCheck(
        checks,
        "completed_forgets_stayed_absent",
        forgottenBeforeKill > 0 && forgottenAbsent === forgottenBeforeKill,
        `${forgottenAbsent}/${forgottenBeforeKill} forgotten rows absent`,
      );
      recordCheck(
        checks,
        "tombstones_intact",
        forgottenBeforeKill > 0 && tombstonesIntact === forgottenBeforeKill,
        `${tombstonesIntact}/${forgottenBeforeKill} tombstones present`,
      );
    } finally {
      engine.close();
    }
  } catch (error) {
    recordCheck(checks, "crash_probe_completed", false, errorMessage(error));
  } finally {
    await safeReap(worker);
    if (disposableRoot) rmSync(root, { recursive: true, force: true });
  }

  const elapsedMs = round(performance.now() - startedAt);
  const ok =
    checks.length > 0 &&
    killedBySigkill &&
    committedBeforeKill > 0 &&
    forgottenBeforeKill > 0 &&
    committedSurvived === committedBeforeKill &&
    forgottenAbsent === forgottenBeforeKill &&
    tombstonesIntact === forgottenBeforeKill &&
    integrityOk &&
    auditChainOk &&
    checks.every((check) => check.ok);

  return {
    ok,
    root,
    disposableRoot,
    killedBySigkill,
    killSignal,
    killTimedOut,
    committedBeforeKill,
    forgottenBeforeKill,
    committedSurvived,
    forgottenAbsent,
    tombstonesIntact,
    walBytesAtCrash,
    dbBytesAtCrash,
    integrityOk,
    integrityDetail,
    auditChainOk,
    auditFailures,
    elapsedMs,
    checks,
  };
}

// ---------------------------------------------------------------------------
// Probe D — Hot VACUUM INTO backup & restore
// ---------------------------------------------------------------------------

export interface ParityQuery {
  query: string;
  scopeId: string;
  k?: number;
}

export interface BackupRestoreOptions {
  root?: string;
  dataDir?: string;
  engine?: CortexEngine;
  parityQueries?: ParityQuery[];
  tamperCheck?: boolean;
  force?: boolean;
}

export interface BackupRestoreProbeResult {
  ok: boolean;
  root: string;
  disposableRoot: boolean;
  backupDir: string;
  restoreDir: string;
  backupElapsedMs: number;
  restoreElapsedMs: number;
  dbBytes: number;
  walBytesAtBackup: number;
  backupThroughputMbPerSec: number;
  restoreThroughputMbPerSec: number;
  manifestChecksumsOk: boolean;
  manifestFilesChecked: number;
  manifestDigest: string;
  manifestAuditMatchesRestore: boolean;
  postRestoreAuditValid: boolean;
  postRestoreIntegrityOk: boolean;
  recallParity: boolean;
  parityQueries: number;
  parityMatched: number;
  parityExactMatches: number;
  parityBoundarySwaps: number;
  tamperCheckPerformed: boolean;
  tamperChecksumRejected: boolean | null;
  counts: BackupCounts;
  elapsedMs: number;
  checks: ProbeCheck[];
}

interface ParityCapture {
  query: string;
  scopeId: string;
  status: string;
  ids: string[];
}

async function captureRecallParity(
  engine: CortexEngine,
  queries: readonly ParityQuery[],
): Promise<ParityCapture[]> {
  const captures: ParityCapture[] = [];
  for (const query of queries) {
    const response = await engine.recall({
      scopeId: query.scopeId,
      query: query.query,
      k: query.k ?? 5,
    });
    captures.push({
      query: query.query,
      scopeId: query.scopeId,
      status: response.status,
      ids: response.items.map((item) => item.id).sort(),
    });
  }
  return captures;
}

/**
 * Compare pre/post-restore recall captures.
 *
 * A restore runs `rebuildFromEvidence()`, which re-embeds the scope; a near-tie
 * at the k-th boundary can swap one item even though the index is equivalent.
 * Parity therefore requires the same status and either an exact id list or at
 * most one swapped boundary item (equal list length and overlap >= len - 1).
 */
function compareParity(
  left: readonly ParityCapture[],
  right: readonly ParityCapture[],
): { matched: number; exact: number; boundarySwaps: number } {
  if (left.length !== right.length) return { matched: 0, exact: 0, boundarySwaps: 0 };
  let matched = 0;
  let exact = 0;
  let boundarySwaps = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b) continue;
    if (a.status !== b.status) continue;
    const sameIds =
      a.ids.length === b.ids.length &&
      a.ids.every((id, idIndex) => id === b.ids[idIndex]);
    if (sameIds) {
      matched += 1;
      exact += 1;
      continue;
    }
    if (a.ids.length === b.ids.length && a.ids.length > 0) {
      const rightSet = new Set(b.ids);
      const overlap = a.ids.filter((id) => rightSet.has(id)).length;
      if (overlap >= a.ids.length - 1) {
        matched += 1;
        boundarySwaps += 1;
      }
    }
  }
  return { matched, exact, boundarySwaps };
}

function defaultParityQueriesFor(engine: CortexEngine, seededTruth?: { positiveQuery: string; scopeId: string }): ParityQuery[] {
  if (seededTruth) {
    return [
      { query: seededTruth.positiveQuery, scopeId: seededTruth.scopeId, k: 5 },
      { query: "Orion Program steering committee", scopeId: seededTruth.scopeId, k: 5 },
      { query: "vendor invoice total", scopeId: seededTruth.scopeId, k: 5 },
    ];
  }
  const scopes = engine.listScopes();
  for (const scope of scopes) {
    const evidence = engine.listEvidence(scope.id);
    const first = evidence[0];
    if (first && first.content && first.content.trim().length > 0) {
      const words = first.content.trim().split(/\s+/u).slice(0, 6).join(" ");
      return [{ query: words, scopeId: scope.id, k: 5 }];
    }
  }
  return [];
}

export async function runBackupRestoreProbe(
  options: BackupRestoreOptions = {},
): Promise<BackupRestoreProbeResult> {
  const startedAt = performance.now();
  const disposableRoot = options.root === undefined;
  const workRoot = options.root ? resolve(options.root) : mkdtempSync(join(tmpdir(), "cortex-ops-backup-"));
  if (options.root) mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const backupDir = join(workRoot, "backup");
  const restoreDir = join(workRoot, "restore");
  const tamperedDir = join(workRoot, "backup-tampered");
  const tamperedTarget = join(workRoot, "tampered-target");
  const checks: ProbeCheck[] = [];
  const force = options.force ?? false;
  let sourceEngine: CortexEngine | undefined;
  let ownSourceEngine = false;
  let dataDir = options.dataDir ? resolve(options.dataDir) : join(workRoot, "data");
  let parityQueries = options.parityQueries ?? [];
  let sourceCaptures: ParityCapture[] = [];

  let backupElapsedMs = 0;
  let restoreElapsedMs = 0;
  let dbBytes = 0;
  let walBytesAtBackup = 0;
  let manifestChecksumsOk = false;
  let manifestFilesChecked = 0;
  let backupManifestDigest = "";
  let backupAuditHeadHash = "";
  let manifestAuditMatchesRestore = false;
  let postRestoreAuditValid = false;
  let postRestoreIntegrityOk = false;
  let recallParity = false;
  let parityQueriesCount = 0;
  let parityMatched = 0;
  let parityExactMatches = 0;
  let parityBoundarySwaps = 0;
  let tamperCheckPerformed = false;
  let tamperChecksumRejected: boolean | null = null;
  let counts: BackupCounts = {
    scopes: 0,
    principals: 0,
    evidence: 0,
    beliefs: 0,
    tombstones: 0,
    derivations: 0,
    entities: 0,
    entityLinks: 0,
    relations: 0,
    vectors: 0,
    encryptionKeys: 0,
    workOrders: 0,
    auditEntries: 0,
  };

  try {
    // ------------------------------------------------------------------
    // 1. Source data: seeded demo fixture or caller-supplied data/engine
    // ------------------------------------------------------------------
    let seededTruth: { positiveQuery: string; scopeId: string } | undefined;
    if (options.engine) {
      sourceEngine = options.engine;
      if (!options.dataDir) {
        const dbPath = sourceEngine.db.path;
        if (dbPath === ":memory:" || dbPath.startsWith("file::memory:")) {
          throw new Error("runBackupRestoreProbe requires a file-backed engine or --dataDir");
        }
        dataDir = dirname(resolve(dbPath));
      }
    } else if (options.dataDir) {
      sourceEngine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
      ownSourceEngine = true;
    } else {
      const seeded = await seedDemoData(dataDir);
      sourceEngine = seeded.engine;
      ownSourceEngine = true;
      seededTruth = { positiveQuery: seeded.truth.positiveQuery, scopeId: seeded.scopeId };
    }
    if (parityQueries.length === 0) {
      parityQueries = defaultParityQueriesFor(sourceEngine, seededTruth);
    }
    parityQueriesCount = parityQueries.length;
    sourceEngine.db.exec("PRAGMA busy_timeout = 30000");
    sourceCaptures = await captureRecallParity(sourceEngine, parityQueries);
    walBytesAtBackup = fileSizeBytes(join(dataDir, "cortex.db-wal"));

    // ------------------------------------------------------------------
    // 2. Hot VACUUM INTO backup while the source engine stays open
    // ------------------------------------------------------------------
    const backupStart = performance.now();
    const backup = await createBackup(dataDir, backupDir, { force });
    backupElapsedMs = Math.max(0, performance.now() - backupStart);
    backupManifestDigest = manifestDigest(backup.manifest);
    backupAuditHeadHash = backup.manifest.auditHeadHash;
    const dbEntry = backup.manifest.files.find(
      (entry) => entry.path === backup.manifest.databaseFile,
    );
    dbBytes = dbEntry?.bytes ?? fileSizeBytes(join(backupDir, backup.manifest.databaseFile));
    const backupSpeed = throughputMbPerSec(dbBytes, backupElapsedMs);
    walBytesAtBackup = Math.max(walBytesAtBackup, fileSizeBytes(join(dataDir, "cortex.db-wal")));

    // Manifest checksum verification (every archived file).
    const manifest = readBackupManifest(backupDir);
    const checksumIssues: string[] = [];
    for (const entry of manifest.files) {
      const full = join(backupDir, ...entry.path.split("/"));
      if (!existsSync(full)) {
        checksumIssues.push(`${entry.path}: missing`);
        continue;
      }
      if (statSync(full).size !== entry.bytes) {
        checksumIssues.push(`${entry.path}: size mismatch`);
        continue;
      }
      const digest = await sha256File(full);
      if (digest !== entry.sha256) {
        checksumIssues.push(`${entry.path}: sha256 mismatch`);
      }
    }
    manifestChecksumsOk = checksumIssues.length === 0;
    manifestFilesChecked = manifest.files.length;
    recordCheck(
      checks,
      "manifest_checksums_ok",
      manifestChecksumsOk,
      `${manifestFilesChecked} files${checksumIssues.length > 0 ? `: ${checksumIssues.join("; ")}` : ""}`,
    );
    recordCheck(
      checks,
      "hot_backup_captured",
      backupElapsedMs >= 0 && dbBytes > 0 && backupSpeed >= 0,
      `${round(backupElapsedMs)} ms, ${dbBytes} bytes, ${backupSpeed} MB/s, wal=${walBytesAtBackup} bytes`,
    );

    // ------------------------------------------------------------------
    // 3. Restore and verify audit chain + recall parity
    // ------------------------------------------------------------------
    const restoreStart = performance.now();
    const restored = await restoreBackup(backupDir, restoreDir, { force });
    restoreElapsedMs = Math.max(0, performance.now() - restoreStart);
    const restoreSpeed = throughputMbPerSec(dbBytes, restoreElapsedMs);
    counts = restored.verification.counts;
    manifestAuditMatchesRestore =
      restored.verification.verifyAuditChain.ok &&
      restored.verification.verifyAuditChain.headHash === backupAuditHeadHash;
    postRestoreAuditValid =
      manifestAuditMatchesRestore &&
      (restored.verification.postRebuild === undefined ||
        restored.verification.postRebuild.ok);
    recordCheck(
      checks,
      "restore_audit_chain_ok",
      postRestoreAuditValid,
      `head=${restored.verification.verifyAuditChain.headHash.slice(0, 12)} entries=${restored.verification.verifyAuditChain.auditEntries}`,
    );

    const restoredEngine = new CortexEngine({ dbPath: join(restoreDir, "cortex.db") });
    try {
      restoredEngine.db.exec("PRAGMA busy_timeout = 30000");
      const integrity = sqliteIntegrityCheck(restoredEngine);
      postRestoreIntegrityOk = integrity.ok;
      recordCheck(checks, "restore_integrity_ok", postRestoreIntegrityOk, integrity.detail);
      const restoredCaptures = await captureRecallParity(restoredEngine, parityQueries);
      const comparison = compareParity(sourceCaptures, restoredCaptures);
      parityMatched = comparison.matched;
      parityExactMatches = comparison.exact;
      parityBoundarySwaps = comparison.boundarySwaps;
      recallParity = parityMatched === sourceCaptures.length && sourceCaptures.length > 0;
      recordCheck(
        checks,
        "recall_parity",
        recallParity,
        `${parityMatched}/${sourceCaptures.length} parity queries matched (exact=${parityExactMatches}, boundarySwaps=${parityBoundarySwaps})`,
      );
    } finally {
      restoredEngine.close();
    }
    recordCheck(
      checks,
      "restore_timing_recorded",
      restoreElapsedMs >= 0 && restoreSpeed >= 0,
      `${round(restoreElapsedMs)} ms, ${restoreSpeed} MB/s`,
    );

    // ------------------------------------------------------------------
    // 4. Fail-closed tampered archive rejection (copy + flip one byte)
    // ------------------------------------------------------------------
    if (options.tamperCheck !== false && manifestChecksumsOk) {
      tamperCheckPerformed = true;
      cpSync(backupDir, tamperedDir, { recursive: true });
      const tamperedDbPath = join(tamperedDir, manifest.databaseFile);
      const bytes = readFileSync(tamperedDbPath);
      if (bytes.length > 0) {
        const index = Math.floor(bytes.length / 2);
        bytes[index] = (bytes[index] ?? 0) ^ 0xff;
        writeFileSync(tamperedDbPath, bytes);
      }
      let rejected = false;
      try {
        await restoreBackup(tamperedDir, tamperedTarget);
      } catch (error) {
        rejected = /restore\.checksum_failed/iu.test(errorMessage(error));
      }
      tamperChecksumRejected = rejected && !existsSync(tamperedTarget);
      recordCheck(
        checks,
        "tampered_archive_rejected_before_target_write",
        tamperChecksumRejected,
        `rejected=${rejected} targetCreated=${existsSync(tamperedTarget)}`,
      );
    }
  } catch (error) {
    recordCheck(checks, "backup_restore_probe_completed", false, errorMessage(error));
  } finally {
    if (ownSourceEngine) {
      try {
        sourceEngine?.close();
      } catch {
        /* already closed */
      }
    }
    if (disposableRoot) rmSync(workRoot, { recursive: true, force: true });
  }

  const elapsedMs = round(performance.now() - startedAt);
  const ok =
    checks.length > 0 &&
    manifestChecksumsOk &&
    manifestAuditMatchesRestore &&
    postRestoreAuditValid &&
    postRestoreIntegrityOk &&
    recallParity &&
    (tamperCheckPerformed ? tamperChecksumRejected === true : true) &&
    checks.every((check) => check.ok);

  return {
    ok,
    root: workRoot,
    disposableRoot,
    backupDir,
    restoreDir,
    backupElapsedMs: round(backupElapsedMs),
    restoreElapsedMs: round(restoreElapsedMs),
    dbBytes,
    walBytesAtBackup,
    backupThroughputMbPerSec: throughputMbPerSec(dbBytes, backupElapsedMs),
    restoreThroughputMbPerSec: throughputMbPerSec(dbBytes, restoreElapsedMs),
    manifestChecksumsOk,
    manifestFilesChecked,
    manifestDigest: backupManifestDigest,
    manifestAuditMatchesRestore,
    postRestoreAuditValid,
    postRestoreIntegrityOk,
    recallParity,
    parityQueries: parityQueriesCount,
    parityMatched,
    parityExactMatches,
    parityBoundarySwaps,
    tamperCheckPerformed,
    tamperChecksumRejected,
    counts,
    elapsedMs,
    checks,
  };
}

// ---------------------------------------------------------------------------
// Child-process worker entry points
// ---------------------------------------------------------------------------

if (import.meta.main) {
  const mode = process.argv[2];
  const rest = process.argv.slice(3);
  try {
    if (mode === "--writer-worker") {
      await writerWorkerMain(rest);
    } else if (mode === "--crash-worker") {
      await crashWorkerMain(rest);
    } else {
      process.stderr.write(
        "Usage: bun run resilience.ts --writer-worker ... | --crash-worker ...\n",
      );
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}

/** Deterministic digest helper used by runner/tests for seed provenance. */
export function resilienceSeedDigest(): string {
  return createHash("sha256").update(`cortex/resilience-lab:v1:${RESILIENCE_SEED}`).digest("hex");
}
