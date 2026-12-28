/**
 * p99 jobs lane — observable learning-job crash cut and effect count.
 *
 * Uses a disposable real Core store with a fixed clock. The parent stages and
 * explicitly promotes one consented learning event, optionally claims its
 * consolidation job, closes the store, then a bounded child process reopens at
 * a deterministic clock, drains learning work and observes the persisted
 * consolidation row, job status and CLI p97 readiness. An independent JSONL
 * event ledger inside the disposable directory cross-checks effect counts.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { readLearningReadiness } from "../../../packages/cli/src/p97-learning-readiness.ts";
import {
  appendLedgerEvent,
  countLedgerEffects,
  readLedgerEvents,
} from "./p99-event-ledger.ts";
import {
  makeTempDir,
  parseJsonLine,
  privateEnv,
  removeTempDir,
  runChild,
} from "./p89-support.ts";

export const P99_JOBS_BASE_NOW = Date.UTC(2026, 11, 28, 12);
export const P99_JOBS_LEASE_TTL_MS = 30_000;
export const P99_JOBS_CHILD_TIMEOUT_MS = 20_000;

const CHILD_FLAG = "--p99-jobs-child";
const SCOPE_ID = "scope_p99_jobs";
const SESSION_ID = "session:p99-jobs";
const EVENT_ID = "event-p99-jobs";
const EVENT_CONTENT = "Route ordinary parcels through Blue depot.";
const PRINCIPAL_ID = "human:p99-jobs";

export interface JobRecoveryObservation {
  status: string;
  processed: number;
  ready: boolean;
  effects: number;
}

export interface JobRecoveryDiagnostic {
  kind:
    | "recovered_after_expiry"
    | "stranded_expired_false_ready"
    | "stranded_expired_not_ready"
    | "unexpected";
  recovered: boolean;
  falseReady: boolean;
}

interface JobChildPayload {
  dbPath: string;
  ledgerPath: string;
  reopenNow: number;
  scopeId: string;
  workOrderId: string;
  expectedPrincipalId: string;
  signer: PrincipalKeypair;
}

interface PersistedConsolidation {
  total: number;
  effects: number;
  observations: Array<Record<string, unknown>>;
}

function asJobRecoveryObservation(value: unknown): JobRecoveryObservation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("p99-jobs child returned a non-object result");
  }
  const record = value as Record<string, unknown>;
  const status = record["status"];
  const processed = record["processed"];
  const ready = record["ready"];
  const effects = record["effects"];
  if (
    typeof status !== "string" ||
    typeof processed !== "number" || !Number.isInteger(processed) || processed < 0 ||
    typeof ready !== "boolean" ||
    typeof effects !== "number" || !Number.isInteger(effects) || effects < 0
  ) {
    throw new Error("p99-jobs child result has invalid fields");
  }
  return { status, processed, ready, effects };
}

function observationSources(value: unknown): Array<{ principalId?: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is { principalId?: string } =>
      entry !== null && typeof entry === "object" && !Array.isArray(entry),
  );
}

function persistedConsolidation(
  engine: CortexEngine,
  scopeId: string,
  expectedPrincipalId: string,
): PersistedConsolidation {
  let row: { result_json: string } | undefined;
  try {
    row = engine.db
      .prepare(
        `SELECT result_json FROM p65_consolidated_observations WHERE scope_id = ?`,
      )
      .get<{ result_json: string }>(scopeId);
  } catch {
    // No successful consolidation has initialized the p65 table yet.
    return { total: 0, effects: 0, observations: [] };
  }
  if (!row || typeof row.result_json !== "string") {
    return { total: 0, effects: 0, observations: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.result_json);
  } catch {
    throw new Error("p99-jobs persisted consolidation is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("p99-jobs persisted consolidation is not an object");
  }
  const rawObservations = (parsed as Record<string, unknown>)["observations"];
  const observations = Array.isArray(rawObservations)
    ? rawObservations.filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
  let effects = 0;
  for (const observation of observations) {
    const attributed = observationSources(observation["sources"]).some(
      (source) => source.principalId === expectedPrincipalId,
    );
    if (attributed) effects += 1;
  }
  return { total: observations.length, effects, observations };
}

async function runJobChild(payloadPath: string): Promise<void> {
  const payload = JSON.parse(readFileSync(payloadPath, "utf8")) as JobChildPayload;
  let engine: CortexEngine | undefined;
  const result: JobRecoveryObservation = {
    status: "missing",
    processed: 0,
    ready: false,
    effects: 0,
  };
  try {
    appendLedgerEvent(payload.ledgerPath, {
      type: "child.reopen",
      atMs: payload.reopenNow,
      actor: "child",
      data: { scopeId: payload.scopeId, workOrderId: payload.workOrderId },
    });
    engine = new CortexEngine({
      dbPath: payload.dbPath,
      now: () => payload.reopenNow,
    });
    const drain = await engine.drainLearningIntents(
      payload.scopeId,
      10,
      payload.signer,
    );
    result.processed = drain.processed;
    appendLedgerEvent(payload.ledgerPath, {
      type: "child.drain",
      atMs: payload.reopenNow,
      actor: "child",
      data: {
        scopeId: payload.scopeId,
        processed: drain.processed,
        completed: drain.completed.length,
        failed: drain.failed.length,
      },
    });
    const persisted = persistedConsolidation(
      engine,
      payload.scopeId,
      payload.expectedPrincipalId,
    );
    result.effects = persisted.effects;
    for (let index = 0; index < persisted.observations.length; index += 1) {
      const observation = persisted.observations[index];
      if (observation === undefined) continue;
      const attributed = observationSources(observation["sources"]).some(
        (source) => source.principalId === payload.expectedPrincipalId,
      );
      if (!attributed) continue;
      const observationId = observation["id"];
      appendLedgerEvent(payload.ledgerPath, {
        type: "effect.recorded",
        atMs: payload.reopenNow,
        actor: "child",
        data: {
          scopeId: payload.scopeId,
          principalId: payload.expectedPrincipalId,
          ...(typeof observationId === "string" ? { observationId } : { index }),
        },
      });
    }
    result.status = engine.getWorkOrder(payload.workOrderId)?.status ?? "missing";
    result.ready = readLearningReadiness({
      db: engine.db,
      scopeIds: [payload.scopeId],
      nowMs: payload.reopenNow,
    }).ready;
    appendLedgerEvent(payload.ledgerPath, {
      type: "child.observe",
      atMs: payload.reopenNow,
      actor: "child",
      data: {
        status: result.status,
        processed: result.processed,
        ready: result.ready,
        effects: result.effects,
        consolidationCount: persisted.total,
        principalMatched: persisted.effects === persisted.total && persisted.total > 0,
      },
    });
  } finally {
    engine?.close();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

function verifyLedger(
  ledgerPath: string,
  expectedPrincipalId: string,
  result: JobRecoveryObservation,
): void {
  const events = readLedgerEvents(ledgerPath);
  const types = events.map((event) => event.type);
  for (const required of ["promote", "child.reopen", "child.drain", "child.observe"]) {
    if (!types.includes(required)) {
      throw new Error(`p99-jobs ledger is missing ${required}`);
    }
  }
  const ledgerEffects = countLedgerEffects(events, expectedPrincipalId);
  if (ledgerEffects !== result.effects) {
    throw new Error(
      `p99-jobs ledger effect count ${ledgerEffects} disagrees with observed ${result.effects}`,
    );
  }
  const observed = events.filter((event) => event.type === "child.observe");
  if (observed.length !== 1) {
    throw new Error("p99-jobs ledger must contain exactly one child.observe event");
  }
  const data: Record<string, unknown> = observed[0]?.data ?? {};
  if (
    data["status"] !== result.status ||
    data["processed"] !== result.processed ||
    data["ready"] !== result.ready ||
    data["effects"] !== result.effects
  ) {
    throw new Error("p99-jobs ledger observation disagrees with child result");
  }
}

/**
 * Observe one consented promoted learning job either left open (`expire=false`)
 * or claimed and reopened past its lease (`expire=true`). Every side effect is
 * contained in a disposable directory removed before returning.
 */
export async function observeJobRecovery(
  expire: boolean,
): Promise<JobRecoveryObservation> {
  if (typeof expire !== "boolean") {
    throw new TypeError("observeJobRecovery: expire must be a boolean");
  }
  const dir = makeTempDir("cortex-p99-jobs-");
  let engine: CortexEngine | undefined;
  try {
    const dbPath = join(dir, "cortex.sqlite");
    const ledgerPath = join(dir, "events.jsonl");
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const baseNow = P99_JOBS_BASE_NOW;
    const signer = generateKeypair(PRINCIPAL_ID, "human");
    engine = new CortexEngine({ dbPath, now: () => baseNow });
    engine.registerPrincipal(signer);
    engine.createScope(
      { id: SCOPE_ID, name: "p99 jobs probe", kind: "private" },
      signer,
    );
    engine.configureLearning(
      SCOPE_ID,
      { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
      signer,
    );
    engine.grantContinuity(SCOPE_ID, signer.principalId);
    const staged = engine.appendLearningEvents(
      {
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        consent: true,
        events: [
          {
            eventId: EVENT_ID,
            sequence: 1,
            role: "user",
            content: EVENT_CONTENT,
            timestamp: baseNow,
            final: true,
          },
        ],
      },
      signer,
    );
    const receipt = staged.receipts[0];
    if (!receipt || receipt.status !== "staged" || typeof receipt.revision !== "string") {
      throw new Error("p99-jobs staging did not produce a staged revision");
    }
    const promoted = await engine.promoteLearningEvent(
      {
        scopeId: SCOPE_ID,
        sessionId: SESSION_ID,
        eventId: EVENT_ID,
        revision: receipt.revision,
        consent: true,
      },
      signer,
    );
    appendLedgerEvent(ledgerPath, {
      type: "promote",
      atMs: baseNow,
      actor: "parent",
      data: {
        scopeId: SCOPE_ID,
        principalId: signer.principalId,
        evidenceId: promoted.evidenceId,
        workOrderId: promoted.workOrderId,
      },
    });

    let leaseExpiresAt: number | undefined;
    if (expire) {
      const claimed = engine.claimWorkOrder(
        promoted.workOrderId,
        signer,
        P99_JOBS_LEASE_TTL_MS,
      );
      if (claimed.status !== "claimed") {
        throw new Error(`p99-jobs claim left order ${claimed.status}`);
      }
      leaseExpiresAt = claimed.leaseExpiresAt;
      appendLedgerEvent(ledgerPath, {
        type: "claim",
        atMs: baseNow,
        actor: "parent",
        data: {
          workOrderId: promoted.workOrderId,
          generation: claimed.generation ?? 0,
          attempt: claimed.attempt ?? 0,
          leaseExpiresAt: leaseExpiresAt ?? null,
        },
      });
    }

    const reopenNow = expire
      ? baseNow + P99_JOBS_LEASE_TTL_MS + 1
      : baseNow;
    engine.close();
    engine = undefined;
    appendLedgerEvent(ledgerPath, {
      type: "parent.close",
      atMs: baseNow,
      actor: "parent",
      data: { reopenNow, expiredLease: expire && leaseExpiresAt !== undefined && reopenNow >= leaseExpiresAt },
    });

    const payload: JobChildPayload = {
      dbPath,
      ledgerPath,
      reopenNow,
      scopeId: SCOPE_ID,
      workOrderId: promoted.workOrderId,
      expectedPrincipalId: signer.principalId,
      signer,
    };
    const payloadPath = join(dir, "payload.json");
    writeFileSync(payloadPath, JSON.stringify(payload), { mode: 0o600 });
    const stdout = await runChild(
      [
        process.execPath,
        "--no-env-file",
        fileURLToPath(import.meta.url),
        CHILD_FLAG,
        payloadPath,
      ],
      {
        cwd: dir,
        env: privateEnv(home),
        label: "p99-jobs child",
        timeoutMs: P99_JOBS_CHILD_TIMEOUT_MS,
      },
    );
    const result = asJobRecoveryObservation(
      parseJsonLine<unknown>(stdout, "p99-jobs child"),
    );
    verifyLedger(ledgerPath, signer.principalId, result);
    return result;
  } finally {
    try {
      engine?.close();
    } catch {
      // Best-effort close before removing the disposable store.
    }
    removeTempDir(dir);
  }
}

/**
 * Classify an observation without permanently expecting a defect: the S2
 * false-ready finding is reported as a diagnostic and a future correct
 * recovery (done / one processed / one persisted effect / ready) is accepted.
 */
export function diagnoseJobRecovery(
  result: JobRecoveryObservation,
): JobRecoveryDiagnostic {
  if (
    result.status === "done" &&
    result.processed === 1 &&
    result.effects === 1 &&
    result.ready === true
  ) {
    return {
      kind: "recovered_after_expiry",
      recovered: true,
      falseReady: false,
    };
  }
  if (
    result.status === "claimed" &&
    result.processed === 0 &&
    result.effects === 0
  ) {
    const falseReady = result.ready === true;
    return {
      kind: falseReady
        ? "stranded_expired_false_ready"
        : "stranded_expired_not_ready",
      recovered: false,
      falseReady,
    };
  }
  return { kind: "unexpected", recovered: false, falseReady: false };
}

async function main(): Promise<void> {
  const [flag, payloadPath] = process.argv.slice(2);
  if (flag === CHILD_FLAG && payloadPath !== undefined) {
    await runJobChild(payloadPath);
    return;
  }
  const expire = process.argv.includes("--expire");
  const result = await observeJobRecovery(expire);
  process.stdout.write(
    `${JSON.stringify({ expire, result, diagnostic: diagnoseJobRecovery(result) })}\n`,
  );
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
