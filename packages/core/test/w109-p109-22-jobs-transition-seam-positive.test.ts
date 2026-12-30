import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  CortexError,
  generateKeypair,
  listLearningWorkOrders,
  type WorkOrder,
} from "../src/index.ts";

const T0 = 1_800_000_000_000;
const SCOPE_ID = "scope:p109-22-jobs-transition-seam";
const dirs: string[] = [];

interface AuditProjection {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string;
  payloadHash: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

interface Observation {
  step: string;
  now: number;
  orders: WorkOrder[];
  eligibleOrdinary: string[];
  eligibleLearning: string[];
  audit: AuditProjection[];
}

type ReopenMode = "continuous" | "reopen_every_step" | "reopen_at_boundaries";

interface ScheduleResult {
  observations: Observation[];
  orders: WorkOrder[];
  audit: AuditProjection[];
  eligibleOrdinary: string[];
  eligibleLearning: string[];
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p109-22-positive-"));
  dirs.push(dir);
  return join(dir, "core.sqlite");
}

function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (error) {
    if (error instanceof CortexError) return error.code;
    throw error;
  }
}

function principals() {
  const creator = generateKeypair("human:p109-22-creator", "human");
  const workerA = generateKeypair(
    "agent:p109-22-worker-a",
    "agent",
    "model:p109-22-a",
    creator.principalId,
  );
  const workerB = generateKeypair(
    "agent:p109-22-worker-b",
    "agent",
    "model:p109-22-b",
    creator.principalId,
  );
  return { creator, workerA, workerB };
}

function runSchedule(
  mode: ReopenMode,
  dbPath: string,
  keys: ReturnType<typeof principals>,
): ScheduleResult {
  const clock = { now: T0 };
  let first = true;
  let engine: CortexEngine;
  const open = (): CortexEngine => {
    const next = new CortexEngine({ dbPath, now: () => clock.now });
    if (first) {
      first = false;
      for (const principal of [keys.creator, keys.workerA, keys.workerB]) {
        next.registerPrincipal(principal);
      }
    }
    engine = next;
    return next;
  };
  const reopen = () => {
    engine.close();
    engine = open();
  };
  engine = open();

  const observations: Observation[] = [];
  const snapshotOrders = (): WorkOrder[] => plain(engine.listWorkOrders(SCOPE_ID));
  const snapshotAudit = (): AuditProjection[] =>
    engine.listAuditEntries(SCOPE_ID).map((entry) => ({
      seq: entry.seq,
      scopeId: entry.scopeId,
      entryType: String(entry.entryType),
      ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
      payloadHash: entry.payloadHash,
      createdAt: entry.createdAt,
      ...(entry.metadata !== undefined ? { metadata: plain(entry.metadata) } : {}),
    }));
  const lastObservation = (): Observation => {
    const last = observations[observations.length - 1];
    if (!last) throw new Error("expected an observation");
    return last;
  };
  const observe = (step: string, options?: { boundary?: boolean }) => {
    if (options?.boundary && mode === "reopen_at_boundaries") reopen();
    observations.push({
      step,
      now: clock.now,
      orders: snapshotOrders(),
      eligibleOrdinary: engine.listEligibleWorkOrders(SCOPE_ID, 50).map((order) => order.id),
      eligibleLearning: listLearningWorkOrders(engine, SCOPE_ID, 50).map((order) => order.id),
      audit: snapshotAudit(),
    });
    if (mode === "reopen_every_step") reopen();
  };

  try {
    const scope = engine.createScope(
      { id: SCOPE_ID, name: "p109-22 jobs transition seam", kind: "private" },
      keys.creator,
    );
    expect(scope.id).toBe(SCOPE_ID);

    clock.now = T0 + 100;
    const a = engine.enqueueWorkIntent(
      SCOPE_ID,
      "compile.ingest",
      "doc:p109-22-a",
      7,
      keys.creator,
    );
    expect(a).toMatchObject({
      status: "open",
      generation: 0,
      attempt: 0,
      createdBy: keys.creator.principalId,
      inputRevision: "7",
      operation: { target: "doc:p109-22-a", revision: 7 },
      createdAt: T0 + 100,
      updatedAt: T0 + 100,
    });

    clock.now = T0 + 200;
    const e = engine.enqueueWorkIntent(
      SCOPE_ID,
      "learning.consolidate",
      "learning:p109-22-expiry",
      3,
      keys.creator,
    );
    expect(e).toMatchObject({
      status: "open",
      generation: 0,
      attempt: 0,
      inputRevision: "3",
      operation: { target: "learning:p109-22-expiry", revision: 3 },
      createdAt: T0 + 200,
      updatedAt: T0 + 200,
    });
    observe("enqueued ordinary and learning intents");
    expect(lastObservation().eligibleOrdinary).toEqual([a.id]);
    expect(lastObservation().eligibleLearning).toEqual([e.id]);

    clock.now = T0 + 1_000;
    const a1 = engine.claimWorkOrder(a.id, keys.workerA, 5_000);
    expect(a1).toMatchObject({
      id: a.id,
      status: "claimed",
      generation: 1,
      attempt: 1,
      leaseOwner: keys.workerA.principalId,
      leaseExpiresAt: T0 + 6_000,
      updatedAt: T0 + 1_000,
    });
    observe("claim 1");
    expect(lastObservation().eligibleOrdinary).toEqual([]);
    expect(lastObservation().eligibleLearning).toEqual([e.id]);

    clock.now = T0 + 1_010;
    const af1 = engine.failWorkOrder(a.id, keys.workerA, "transient", true, a1.generation);
    expect(af1).toMatchObject({
      id: a.id,
      status: "open",
      generation: 1,
      attempt: 1,
      failureCode: "transient",
      nextEligibleAt: T0 + 2_010,
      updatedAt: T0 + 1_010,
    });
    expect(af1.leaseOwner).toBeUndefined();
    expect(af1.leaseExpiresAt).toBeUndefined();
    expect(af1.result).toBeUndefined();
    observe("fail 1 schedules 1s retry");

    clock.now = T0 + 2_009;
    observe("1s retry boundary minus 1ms", { boundary: true });
    expect(lastObservation().eligibleOrdinary).not.toContain(a.id);
    clock.now = T0 + 2_010;
    observe("1s retry due boundary", { boundary: true });
    expect(lastObservation().eligibleOrdinary).toEqual([a.id]);

    const a2 = engine.claimWorkOrder(a.id, keys.workerB, 5_000);
    expect(a2).toMatchObject({
      id: a.id,
      status: "claimed",
      generation: 2,
      attempt: 2,
      leaseOwner: keys.workerB.principalId,
      leaseExpiresAt: T0 + 7_010,
      updatedAt: T0 + 2_010,
    });
    observe("claim 2");

    clock.now = T0 + 2_020;
    const af2 = engine.failWorkOrder(a.id, keys.workerB, "transient", true, a2.generation);
    expect(af2).toMatchObject({
      id: a.id,
      status: "open",
      generation: 2,
      attempt: 2,
      failureCode: "transient",
      nextEligibleAt: T0 + 6_020,
      updatedAt: T0 + 2_020,
    });
    expect(af2.leaseOwner).toBeUndefined();
    expect(af2.leaseExpiresAt).toBeUndefined();
    observe("fail 2 schedules 4s retry");

    clock.now = T0 + 6_019;
    observe("4s retry boundary minus 1ms", { boundary: true });
    expect(lastObservation().eligibleOrdinary).not.toContain(a.id);
    clock.now = T0 + 6_020;
    observe("4s retry due boundary", { boundary: true });
    expect(lastObservation().eligibleOrdinary).toEqual([a.id]);

    const a3 = engine.claimWorkOrder(a.id, keys.workerA, 2_000);
    expect(a3).toMatchObject({
      id: a.id,
      status: "claimed",
      generation: 3,
      attempt: 3,
      leaseOwner: keys.workerA.principalId,
      leaseExpiresAt: T0 + 8_020,
      updatedAt: T0 + 6_020,
    });
    observe("claim 3");

    clock.now = T0 + 8_019;
    observe("third lease expiry minus 1ms", { boundary: true });
    expect(lastObservation().eligibleOrdinary).not.toContain(a.id);
    expect(engine.getWorkOrder(a.id)).toMatchObject({
      status: "claimed",
      generation: 3,
      attempt: 3,
      leaseOwner: keys.workerA.principalId,
    });

    clock.now = T0 + 8_020;
    observe("third lease exact expiry lists exhausted claim", { boundary: true });
    expect(lastObservation().eligibleOrdinary).toContain(a.id);
    const auditBeforeTerminal = engine.listAuditEntries(SCOPE_ID).length;
    expect(errorCode(() => engine.claimWorkOrder(a.id, keys.workerB, 1_000))).toBe(
      "work_order.already_claimed",
    );
    const terminal = engine.getWorkOrder(a.id);
    if (!terminal) throw new Error(`missing work order ${a.id}`);
    expect(terminal).toMatchObject({
      id: a.id,
      status: "failed",
      generation: 3,
      attempt: 3,
      failureCode: "work_order.exhausted",
      updatedAt: T0 + 8_020,
    });
    expect(terminal.leaseOwner).toBeUndefined();
    expect(terminal.leaseExpiresAt).toBeUndefined();
    expect(terminal.nextEligibleAt).toBeUndefined();
    observe("expired third attempt terminalized once");
    expect(lastObservation().eligibleOrdinary).not.toContain(a.id);
    expect(engine.listAuditEntries(SCOPE_ID).length).toBe(auditBeforeTerminal + 1);
    const terminalAudit = engine.listAuditEntries(SCOPE_ID).at(-1);
    expect(terminalAudit?.entryType).toBe("work_order.fail");
    expect(terminalAudit?.targetId).toBe(a.id);
    expect(terminalAudit?.metadata).toEqual({
      code: "work_order.exhausted",
      retryable: false,
      terminal: true,
      generation: 3,
      attempt: 3,
    });

    const terminalSnapshot = plain(terminal);
    const auditAfterTerminal = engine.listAuditEntries(SCOPE_ID).length;
    for (const deltaMs of [1_000, 4_000]) {
      clock.now = T0 + 8_020 + deltaMs;
      expect(errorCode(() => engine.claimWorkOrder(a.id, keys.workerA, 1_000))).toBe(
        "work_order.already_claimed",
      );
      expect(plain(engine.getWorkOrder(a.id))).toEqual(terminalSnapshot);
      if (mode === "reopen_at_boundaries") reopen();
    }
    expect(engine.listAuditEntries(SCOPE_ID).length).toBe(auditAfterTerminal);
    observe("repeated claims cannot spin or mutate exhausted order", { boundary: true });

    clock.now = T0 + 13_030;
    const successor = engine.retryWorkOrder(a.id, keys.creator);
    expect(successor.id).not.toBe(a.id);
    expect(successor.id.startsWith("wo_retry_")).toBe(true);
    expect(successor).toMatchObject({
      scopeId: SCOPE_ID,
      kind: a.kind,
      status: "open",
      createdBy: keys.creator.principalId,
      inputRevision: "7",
      generation: 0,
      attempt: 0,
      createdAt: T0 + 13_030,
      updatedAt: T0 + 13_030,
      operation: { target: "doc:p109-22-a", revision: 7, retryOf: a.id },
    });
    expect(successor.leaseOwner).toBeUndefined();
    expect(successor.leaseExpiresAt).toBeUndefined();
    expect(plain(engine.getWorkOrder(a.id))).toEqual(terminalSnapshot);
    observe("creator retry creates one linked successor");
    const orderCountAfterRetry = engine.listWorkOrders(SCOPE_ID).length;

    clock.now = T0 + 13_040;
    const retryReplay = engine.retryWorkOrder(a.id, keys.creator);
    expect(retryReplay.id).toBe(successor.id);
    expect(engine.listWorkOrders(SCOPE_ID)).toHaveLength(orderCountAfterRetry);
    expect(plain(engine.getWorkOrder(a.id))).toEqual(terminalSnapshot);
    observe("retry replay is idempotent");

    clock.now = T0 + 13_050;
    const s1 = engine.claimWorkOrder(successor.id, keys.workerA, 1_000);
    expect(s1).toMatchObject({
      id: successor.id,
      status: "claimed",
      generation: 1,
      attempt: 1,
      leaseOwner: keys.workerA.principalId,
      leaseExpiresAt: T0 + 14_050,
      updatedAt: T0 + 13_050,
    });
    observe("successor starts a fresh attempt budget");

    clock.now = T0 + 13_060;
    const sDone = engine.submitWorkOrder(
      successor.id,
      keys.workerA,
      { recovered: true },
      s1.generation,
    );
    expect(sDone).toMatchObject({
      id: successor.id,
      status: "done",
      generation: 1,
      attempt: 1,
      result: { recovered: true },
      updatedAt: T0 + 13_060,
    });
    expect(sDone.leaseExpiresAt).toBeUndefined();
    expect(sDone.failureCode).toBeUndefined();
    observe("successor completion");

    clock.now = T0 + 20_000;
    const e1 = engine.claimWorkOrder(e.id, keys.workerA, 2_000);
    expect(e1).toMatchObject({
      id: e.id,
      status: "claimed",
      generation: 1,
      attempt: 1,
      leaseOwner: keys.workerA.principalId,
      leaseExpiresAt: T0 + 22_000,
      updatedAt: T0 + 20_000,
    });
    observe("learning intent claim");

    clock.now = T0 + 21_999;
    observe("learning lease expiry minus 1ms", { boundary: true });
    expect(lastObservation().eligibleLearning).toEqual([]);
    expect(engine.getWorkOrder(e.id)).toMatchObject({
      status: "claimed",
      generation: 1,
      attempt: 1,
      leaseOwner: keys.workerA.principalId,
    });

    clock.now = T0 + 22_000;
    observe("learning lease exact expiry lists order for reclaim", { boundary: true });
    expect(lastObservation().eligibleLearning).toEqual([e.id]);
    const e2 = engine.claimWorkOrder(e.id, keys.workerB, 3_000);
    expect(e2).toMatchObject({
      id: e.id,
      status: "claimed",
      generation: 2,
      attempt: 2,
      leaseOwner: keys.workerB.principalId,
      leaseExpiresAt: T0 + 25_000,
      updatedAt: T0 + 22_000,
    });
    observe("expired lease reclaimed with next generation and attempt");

    clock.now = T0 + 22_010;
    const eDone = engine.submitWorkOrder(e.id, keys.workerB, { ok: true }, e2.generation);
    expect(eDone).toMatchObject({
      id: e.id,
      status: "done",
      generation: 2,
      attempt: 2,
      result: { ok: true },
      updatedAt: T0 + 22_010,
    });
    observe("reclaimed learning intent completed");

    expect(engine.verifyAuditChain().ok).toBe(true);
    const workOrderAudit = engine
      .listAuditEntries(SCOPE_ID)
      .filter((entry) => entry.entryType.startsWith("work_order."))
      .map((entry) => ({
        entryType: String(entry.entryType),
        targetId: entry.targetId,
        metadata: entry.metadata ?? null,
      }));
    expect(workOrderAudit).toEqual([
      {
        entryType: "work_order.create",
        targetId: a.id,
        metadata: { kind: "compile.ingest", inputRevision: "7" },
      },
      {
        entryType: "work_order.create",
        targetId: e.id,
        metadata: { kind: "learning.consolidate", inputRevision: "3" },
      },
      {
        entryType: "work_order.claim",
        targetId: a.id,
        metadata: { generation: 1, attempt: 1 },
      },
      {
        entryType: "work_order.fail",
        targetId: a.id,
        metadata: { code: "transient", retryable: true, terminal: false, generation: 1, attempt: 1 },
      },
      {
        entryType: "work_order.claim",
        targetId: a.id,
        metadata: { generation: 2, attempt: 2 },
      },
      {
        entryType: "work_order.fail",
        targetId: a.id,
        metadata: { code: "transient", retryable: true, terminal: false, generation: 2, attempt: 2 },
      },
      {
        entryType: "work_order.claim",
        targetId: a.id,
        metadata: { generation: 3, attempt: 3 },
      },
      {
        entryType: "work_order.fail",
        targetId: a.id,
        metadata: {
          code: "work_order.exhausted",
          retryable: false,
          terminal: true,
          generation: 3,
          attempt: 3,
        },
      },
      {
        entryType: "work_order.create",
        targetId: successor.id,
        metadata: { kind: "compile.ingest", inputRevision: "7" },
      },
      {
        entryType: "work_order.claim",
        targetId: successor.id,
        metadata: { generation: 1, attempt: 1 },
      },
      {
        entryType: "work_order.submit",
        targetId: successor.id,
        metadata: { generation: 1, attempt: 1 },
      },
      {
        entryType: "work_order.claim",
        targetId: e.id,
        metadata: { generation: 1, attempt: 1 },
      },
      {
        entryType: "work_order.claim",
        targetId: e.id,
        metadata: { generation: 2, attempt: 2 },
      },
      {
        entryType: "work_order.submit",
        targetId: e.id,
        metadata: { generation: 2, attempt: 2 },
      },
    ]);

    return {
      observations,
      orders: snapshotOrders(),
      audit: snapshotAudit(),
      eligibleOrdinary: engine.listEligibleWorkOrders(SCOPE_ID, 50).map((order) => order.id),
      eligibleLearning: listLearningWorkOrders(engine, SCOPE_ID, 50).map((order) => order.id),
    };
  } finally {
    engine.close();
  }
}

describe("p109-22 jobs transition seam positive control", () => {
  test("claim, retry, expiry reclaim and third-attempt terminalization match identically across reopen schedules", () => {
    const keys = principals();
    const modes: ReopenMode[] = [
      "continuous",
      "reopen_every_step",
      "reopen_at_boundaries",
    ];
    const results = modes.map((mode) => runSchedule(mode, tempDb(), keys));
    const baseline = results[0];
    if (!baseline) throw new Error("expected a baseline schedule");
    for (const result of results.slice(1)) {
      expect(result.observations).toEqual(baseline.observations);
      expect(result.orders).toEqual(baseline.orders);
      expect(result.audit).toEqual(baseline.audit);
      expect(result.eligibleOrdinary).toEqual(baseline.eligibleOrdinary);
      expect(result.eligibleLearning).toEqual(baseline.eligibleLearning);
    }
    expect(baseline.eligibleOrdinary).toEqual([]);
    expect(baseline.eligibleLearning).toEqual([]);
    expect(
      baseline.orders.map((order) => [
        order.kind,
        order.status,
        order.generation,
        order.attempt,
      ]),
    ).toEqual([
      ["compile.ingest", "failed", 3, 3],
      ["learning.consolidate", "done", 2, 2],
      ["compile.ingest", "done", 1, 1],
    ]);
  });
});
