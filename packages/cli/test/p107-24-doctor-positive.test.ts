/**
 * Wave 107 Lane 8 independent positive control — upgraded cortex doctor.
 *
 * Fixture: a clean disposable install rooted in a fresh temporary HOME with no
 * ambient CORTEX_* variables and no pre-existing config/store. `cortex init
 * --json` creates the default local store (`$HOME/.cortex/cortex.db`,
 * scope:private); then the test runs the real command
 * `cortex doctor --disposable --offline --json` through runCli.
 *
 * Required observations:
 *   - capabilities keep `configured`, `loadObserved` and `usable` as distinct
 *     boolean fields, with usable => loadObserved and at least one clean-install
 *     default capability observed loaded and usable while not configured via env.
 *   - a real local queue readiness receipt binds to the actual local store
 *     fingerprint/scope and matches an independent read-only readiness snapshot
 *     of that store (clean install: unknown drain, zero failures/queued/dirty).
 *   - disposable roundtrip returns a non-redacted verified quote from the
 *     actual probe recall.
 *   - durationMs is a finite measured duration bounded by the outer CLI wall
 *     clock, and no probe temp directory is left behind.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runCli } from "../src/index.ts";
import { DOCTOR_PROBE_PREFIX, DOCTOR_REPORT_SCHEMA } from "../src/p64-doctor.ts";
import { readLearningReadinessFromPath } from "../src/p97-learning-readiness.ts";

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonLine(result: {
  stdout: string;
  stderr: string;
  exitCode: number;
}): UnknownRecord {
  const line = result.stdout.trim().split("\n").filter(Boolean).pop() ?? "";
  if (line.length === 0) {
    throw new Error(`no JSON output (exit ${result.exitCode}): ${result.stderr.slice(-1200)}`);
  }
  return JSON.parse(line) as UnknownRecord;
}

function baseEnv(home: string): Record<string, string | undefined> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
  };
}

function stringField(record: UnknownRecord, keys: readonly string[], label: string): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  throw new Error(`missing ${label}; expected one of ${keys.join(", ")}`);
}

function numberField(record: UnknownRecord, keys: readonly string[], label: string): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number") {
      expect(Number.isFinite(value)).toBe(true);
      return value;
    }
  }
  throw new Error(`missing ${label}; expected one of ${keys.join(", ")}`);
}

function capabilityRecords(report: UnknownRecord): UnknownRecord[] {
  const diagnostics = isRecord(report["diagnostics"]) ? report["diagnostics"] : undefined;
  const lifecycle = isRecord(report["lifecycle"]) ? report["lifecycle"] : undefined;
  const candidates = [
    report["capabilities"],
    report["capabilityDiagnostics"],
    report["capabilityStates"],
    diagnostics?.["capabilities"],
    diagnostics?.["capabilityStates"],
    lifecycle?.["capabilities"],
  ];
  const records: UnknownRecord[] = [];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      records.push(...candidate.filter(isRecord));
    } else if (isRecord(candidate)) {
      records.push(...Object.values(candidate).filter(isRecord));
    }
  }
  return records;
}

function queueReceiptCandidates(report: UnknownRecord): UnknownRecord[] {
  const lifecycle = isRecord(report["lifecycle"]) ? report["lifecycle"] : undefined;
  const receipts = isRecord(report["receipts"]) ? report["receipts"] : undefined;
  const candidates = [
    report["queueReceipt"],
    report["queueReadinessReceipt"],
    report["localQueueReceipt"],
    report["readinessReceipt"],
    lifecycle?.["queueReceipt"],
    lifecycle?.["queueReadinessReceipt"],
    lifecycle?.["queue"],
    receipts?.["queue"],
    receipts?.["queueReadiness"],
    receipts?.["localQueue"],
  ];
  return candidates.filter(isRecord);
}

function pickQueueReceipt(report: UnknownRecord): UnknownRecord {
  const candidates = queueReceiptCandidates(report);
  const preferred = candidates.find(
    (candidate) =>
      typeof (candidate["storeFingerprint"] ??
        candidate["fingerprint"] ??
        candidate["targetFingerprint"]) === "string" ||
      isRecord(candidate["readiness"]) ||
      isRecord(candidate["learningReadiness"]) ||
      typeof candidate["state"] === "string",
  );
  const receipt = preferred ?? candidates[0];
  if (receipt === undefined) {
    throw new Error(
      "doctor report is missing a local queue readiness receipt (queueReceipt/queueReadinessReceipt/lifecycle.queueReceipt)",
    );
  }
  return receipt;
}

function extractVerifiedQuote(disposable: UnknownRecord): { quote: string; verified: boolean } {
  const steps = isRecord(disposable["steps"]) ? disposable["steps"] : {};
  const recall = isRecord(steps["recall"]) ? steps["recall"] : {};
  const verification = isRecord(disposable["verification"]) ? disposable["verification"] : {};
  const quoteCandidates = [
    disposable["quote"],
    disposable["verifiedQuote"],
    disposable["roundtripQuote"],
    disposable["recallQuote"],
    recall["quote"],
    recall["verifiedQuote"],
    verification["quote"],
  ];
  let quote = "";
  for (const candidate of quoteCandidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      quote = candidate;
      break;
    }
  }
  const verified =
    [
      disposable["quoteVerified"],
      disposable["quoteMatched"],
      recall["quoteVerified"],
      recall["quoteMatched"],
      recall["verified"],
      verification["verified"],
      verification["quoteVerified"],
    ].some((value) => value === true) ||
    [
      disposable["quoteStatus"],
      recall["quoteStatus"],
      verification["status"],
    ].some(
      (value) =>
        typeof value === "string" && /^(verified|exact|matched|ok)$/i.test(value.trim()),
    );
  return { quote, verified };
}

describe("Wave 107 Lane 8 — clean-install doctor positive control", () => {
  test("cortex doctor --disposable --offline --json returns tri-state capabilities, local queue receipt, verified quote and measured durationMs", async () => {
    const root = mkdtempSync(join(tmpdir(), "cortex-p107-24-doctor-"));
    try {
      const home = join(root, "home");
      const project = join(root, "project");
      mkdirSync(home, { recursive: true });
      mkdirSync(project, { recursive: true });
      const env = baseEnv(home);

      // Clean install: fresh HOME, no ambient CORTEX_* env, initialized default store.
      const initResult = await runCli(["init", "--json"], { env });
      expect(initResult.exitCode).toBe(0);
      const initData = parseJsonLine(initResult);
      const dbPath = join(home, ".cortex", "cortex.db");
      expect(initData["command"]).toBe("init");
      expect(initData["dbPath"]).toBe(dbPath);
      expect(initData["scopeId"]).toBe("scope:private");
      expect(existsSync(dbPath)).toBe(true);

      const preexistingProbeDirs = new Set(
        readdirSync(tmpdir()).filter((name) => name.startsWith(DOCTOR_PROBE_PREFIX)),
      );

      const startedAtMs = Date.now();
      const outerStart = performance.now();
      const doctorResult = await runCli(
        ["doctor", "--disposable", "--offline", "--json"],
        { env },
      );
      const outerElapsedMs = performance.now() - outerStart;
      const finishedAtMs = Date.now();

      expect(doctorResult.exitCode).toBe(0);
      const data = parseJsonLine(doctorResult);
      expect(data["command"]).toBe("doctor");
      expect(data["schema"]).toBe(DOCTOR_REPORT_SCHEMA);
      expect(data["contentFree"]).toBe(true);
      expect(data["ok"]).toBe(true);
      expect(data["exitCode"]).toBe(0);

      // Target is the clean local store and the doctor did not create a new one.
      const target = isRecord(data["target"]) ? data["target"] : {};
      expect(target["mode"]).toBe("local");
      expect(target["dbPath"]).toBe(dbPath);
      expect(target["scopeId"]).toBe("scope:private");
      expect(typeof target["storeFingerprint"]).toBe("string");
      expect(String(target["storeFingerprint"])).toMatch(/^sha256:[0-9a-f]{64}$/);
      const targetFingerprint = String(target["storeFingerprint"]);

      // Disposable + offline probes passed on the clean install.
      const disposal = isRecord(data["disposable"]) ? data["disposable"] : {};
      expect(disposal["attempted"]).toBe(true);
      expect(disposal["ok"]).toBe(true);
      expect(disposal["scopeIsolated"]).toBe(true);
      expect(disposal["tempStoreCleaned"]).toBe(true);
      const steps = isRecord(disposal["steps"]) ? disposal["steps"] : {};
      const expectedStepStatuses: ReadonlyArray<readonly [string, string]> = [
        ["record", "recorded"],
        ["recall", "found"],
        ["correct", "corrected"],
        ["freshness", "fresh"],
        ["forget", "tombstoned"],
        ["zeroLeak", "zero_leak"],
        ["cleanup", "cleaned"],
      ];
      for (const [stepName, expectedStatus] of expectedStepStatuses) {
        const step = isRecord(steps[stepName]) ? steps[stepName] : {};
        expect(step["ok"]).toBe(true);
        expect(step["status"]).toBe(expectedStatus);
      }
      const offline = isRecord(data["offline"]) ? data["offline"] : {};
      expect(offline["requested"]).toBe(true);
      expect(offline["ok"]).toBe(true);
      expect(offline["externalEgressAttempts"]).toBe(0);
      expect(offline["attemptedHosts"]).toEqual([]);
      expect(offline["externalConfiguredEgressHosts"]).toEqual([]);

      // 1. Distinct configured / loadObserved / usable fields per capability.
      const capabilities = capabilityRecords(data);
      expect(capabilities.length).toBeGreaterThan(0);
      for (const capability of capabilities) {
        expect(typeof capability["configured"]).toBe("boolean");
        expect(typeof capability["loadObserved"]).toBe("boolean");
        expect(typeof capability["usable"]).toBe("boolean");
        const configured = capability["configured"] as boolean;
        const loadObserved = capability["loadObserved"] as boolean;
        const usable = capability["usable"] as boolean;
        expect([configured, loadObserved, usable].every((value) => typeof value === "boolean"))
          .toBe(true);
        // A capability cannot be usable unless runtime loading was actually observed.
        if (usable) expect(loadObserved).toBe(true);
      }
      // Clean install uses unconfigured Tier-0 defaults: configured=false must not
      // collapse into loadObserved/usable=true.
      const distinguishesConfiguredFromUse = capabilities.some(
        (capability) =>
          capability["configured"] === false &&
          capability["loadObserved"] === true &&
          capability["usable"] === true,
      );
      expect(distinguishesConfiguredFromUse).toBe(true);

      // 2. Real local queue readiness receipt bound to the actual local store.
      const receipt = pickQueueReceipt(data);
      const source = stringField(
        receipt,
        ["source", "kind", "container", "store", "origin"],
        "queue receipt local source",
      );
      expect(source).toMatch(/local|sqlite/i);
      expect(source).not.toMatch(/daemon|remote|https?:/i);
      expect(
        receipt["readOnly"] === true ||
          receipt["mutated"] === false ||
          receipt["writes"] === 0,
      ).toBe(true);
      const observedAtMs = numberField(
        receipt,
        ["observedAtMs", "observedAt", "readAtMs", "capturedAtMs", "sampledAtMs"],
        "queue receipt observedAtMs",
      );
      expect(observedAtMs).toBeGreaterThanOrEqual(startedAtMs - 1_000);
      expect(observedAtMs).toBeLessThanOrEqual(finishedAtMs + 2_000);
      const receiptFingerprint = stringField(
        receipt,
        ["storeFingerprint", "fingerprint", "targetFingerprint"],
        "queue receipt storeFingerprint",
      );
      expect(receiptFingerprint).toBe(targetFingerprint);
      const receiptScope = stringField(
        receipt,
        ["scopeId", "scope"],
        "queue receipt scopeId",
      );
      expect(receiptScope).toBe("scope:private");

      const readinessRecord = [
        receipt["readiness"],
        receipt["learningReadiness"],
        receipt["readinessSnapshot"],
        receipt["queue"],
        receipt,
      ].find(
        (value): value is UnknownRecord =>
          isRecord(value) && typeof value["state"] === "string" && typeof value["ready"] === "boolean",
      );
      if (readinessRecord === undefined) {
        throw new Error("queue readiness receipt did not carry readiness state/ready fields");
      }

      // Independent read-only observation of the same clean local store.
      const independent = readLearningReadinessFromPath({
        dbPath,
        scopeIds: ["scope:private"],
        nowMs: finishedAtMs,
      })!;
      expect(independent.state).toBe("unknown");
      expect(independent.ready).toBe(false);
      expect(independent.reasons).toContain("drain_unknown");
      expect(independent.queuedJobs).toBe(0);
      expect(independent.terminalFailures).toBe(0);
      expect(independent.dirtySections).toBe(0);
      expect(independent.expiredClaims).toBe(0);
      expect(independent.scopeStates).toEqual({ ready: 0, degraded: 0, unknown: 1 });

      expect(readinessRecord["state"]).toBe(independent.state);
      expect(readinessRecord["ready"]).toBe(independent.ready);
      expect(readinessRecord["queuedJobs"]).toBe(independent.queuedJobs);
      expect(readinessRecord["terminalFailures"]).toBe(independent.terminalFailures);
      expect(readinessRecord["dirtySections"]).toBe(independent.dirtySections);
      expect(readinessRecord["expiredClaims"]).toBe(independent.expiredClaims);
      expect(readinessRecord["reasons"]).toEqual(independent.reasons);
      expect(readinessRecord["scopeStates"]).toEqual(independent.scopeStates);

      // 3. Verified round-trip quote from the real disposable probe recall.
      const { quote, verified } = extractVerifiedQuote(disposal);
      expect(quote.length).toBeGreaterThanOrEqual(12);
      expect(quote).not.toMatch(/redacted/i);
      expect(quote).toMatch(/doctor|probe|disposable/i);
      expect(verified).toBe(true);
      const recorded = [
        disposal["recordedContent"],
        disposal["content"],
        disposal["expectedQuote"],
      ].find((value): value is string => typeof value === "string" && value.length > 0);
      if (recorded !== undefined) {
        expect(recorded.includes(quote.trim()) || quote.includes(recorded.trim())).toBe(true);
      }

      // 4. Finite measured durationMs bounded by the outer CLI wall clock.
      const durationRaw = [
        data["durationMs"],
        isRecord(data["timing"]) ? data["timing"]["durationMs"] : undefined,
        isRecord(data["diagnostics"]) ? data["diagnostics"]["durationMs"] : undefined,
      ].find((value) => value !== undefined);
      expect(typeof durationRaw).toBe("number");
      expect(Number.isFinite(durationRaw)).toBe(true);
      const durationMs = durationRaw as number;
      expect(durationMs).toBeGreaterThan(0);
      expect(durationMs).toBeLessThan(60_000);
      expect(outerElapsedMs).toBeGreaterThan(0);
      expect(durationMs).toBeLessThanOrEqual(outerElapsedMs + 250);

      // Cleanup: the doctor leaves no probe temp directory or new store behind.
      const leftoverProbeDirs = readdirSync(tmpdir()).filter(
        (name) =>
          name.startsWith(DOCTOR_PROBE_PREFIX) && !preexistingProbeDirs.has(name),
      );
      expect(leftoverProbeDirs).toEqual([]);
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
