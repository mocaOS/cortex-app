import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
  type WorkOrder,
} from "../src/index.ts";

const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

type RetryableEngine = CortexEngine & {
  retryWorkOrder(id: string, signer: PrincipalKeypair): WorkOrder;
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live100-retry-negative-"));
  const clock = { now: 1_800_000_000_000 };
  const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => clock.now });
  cleanups.push({ engine, dir });
  const creator = generateKeypair("human:retry-creator", "human");
  const worker = generateKeypair("agent:retry-worker", "agent");
  const foreign = generateKeypair("agent:retry-foreign", "agent");
  for (const principal of [creator, worker, foreign]) engine.registerPrincipal(principal);
  return { engine, clock, creator, worker, foreign, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

// The retry entry point is the lane interface; a missing method is interface
// evidence (not a behavioral stop), so report it explicitly.
function retry(engine: CortexEngine, id: string, signer: PrincipalKeypair): WorkOrder {
  const candidate = engine as RetryableEngine;
  if (typeof candidate.retryWorkOrder !== "function") {
    throw new Error("engine.retryWorkOrder is missing");
  }
  return candidate.retryWorkOrder(id, signer);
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

function expireThreeAttempts(
  f: ReturnType<typeof fixture>,
  order: WorkOrder,
  ttlMs = 1_000,
): WorkOrder {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = f.engine.claimWorkOrder(order.id, f.worker, ttlMs);
    expect([claimed.status, claimed.generation, claimed.attempt]).toEqual([
      "claimed",
      attempt,
      attempt,
    ]);
    f.clock.now += ttlMs; // expiry boundary is leaseExpiresAt <= now
  }
  // The first observation after the third expiry must terminalize once.
  expect(errorCode(() => f.engine.claimWorkOrder(order.id, f.worker, ttlMs))).toBe(
    "work_order.already_claimed",
  );
  const terminal = f.engine.getWorkOrder(order.id);
  if (!terminal) throw new Error(`missing work order ${order.id}`);
  expect(terminal.status).toBe("failed");
  expect(terminal.attempt).toBe(3);
  expect(terminal.generation).toBe(3);
  expect(terminal.leaseOwner).toBeUndefined();
  expect(terminal.leaseExpiresAt).toBeUndefined();
  expect(terminal.failureCode ?? "").toMatch(
    /^work_order\.(exhausted|attempts_exhausted)$/,
  );
  return terminal;
}

describe("live100 retry negative — expired third attempt stops", () => {
  test("expired third attempt terminalizes once, is never eligible again, and never spins", () => {
    const f = fixture();
    const parent = f.engine.createWorkOrder(
      {
        scopeId: f.scopeId,
        kind: "maintain",
        operation: { target: "belief:b-expired", revision: 7 },
        inputRevision: "rev-7",
      },
      f.creator,
    );

    const terminal = expireThreeAttempts(f, parent);

    const failAudits = () =>
      f.engine
        .listAuditEntries(f.scopeId)
        .filter(
          (entry) => entry.entryType === "work_order.fail" && entry.targetId === parent.id,
        );
    expect(failAudits()).toHaveLength(1);
    const frozen = JSON.parse(JSON.stringify(terminal)) as WorkOrder;

    // Known-bad counterexample would leave the row claimed/open or keep
    // advancing attempt/generation on repeated claim attempts. Assert the stop
    // persists across time, state, queue selection and audit history.
    for (let repeat = 0; repeat < 4; repeat += 1) {
      f.clock.now += 5_000;
      expect(errorCode(() => f.engine.claimWorkOrder(parent.id, f.worker, 1_000))).toBe(
        "work_order.already_claimed",
      );
      expect(f.engine.getWorkOrder(parent.id)).toEqual(frozen);
      expect(
        f.engine.listEligibleWorkOrders(f.scopeId, 100).some((order) => order.id === parent.id),
      ).toBe(false);
    }
    expect(failAudits()).toHaveLength(1);

    // Matched recovery control: expiry after only the second attempt still
    // reclaims as attempt 3 and can finish normally.
    const control = f.engine.createWorkOrder(
      {
        scopeId: f.scopeId,
        kind: "maintain",
        operation: { target: "belief:b-control", revision: 8 },
        inputRevision: "rev-8",
      },
      f.creator,
    );
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const claimed = f.engine.claimWorkOrder(control.id, f.worker, 1_000);
      expect([claimed.status, claimed.generation, claimed.attempt]).toEqual([
        "claimed",
        attempt,
        attempt,
      ]);
      f.clock.now += 1_000;
    }
    const third = f.engine.claimWorkOrder(control.id, f.worker, 1_000);
    expect([third.status, third.generation, third.attempt]).toEqual(["claimed", 3, 3]);
    const done = f.engine.submitWorkOrder(control.id, f.worker, { ok: true }, third.generation);
    expect(done.status).toBe("done");
  });

  test("creator retry of the terminal parent yields one deterministic linked successor without overwrite", () => {
    const f = fixture();
    const parent = f.engine.createWorkOrder(
      {
        scopeId: f.scopeId,
        kind: "maintain",
        operation: { target: "belief:b-retry", revision: 11 },
        inputRevision: "rev-11",
      },
      f.creator,
    );
    const terminal = expireThreeAttempts(f, parent);
    const countBeforeRetry = f.engine.listWorkOrders(f.scopeId).length;

    const successor = retry(f.engine, parent.id, f.creator);
    expect(successor.id).not.toBe(parent.id);
    expect(successor.status).toBe("open");
    expect(successor.scopeId).toBe(parent.scopeId);
    expect(successor.kind).toBe(parent.kind);
    expect(successor.createdBy).toBe(f.creator.principalId);
    expect(successor.inputRevision).toBe("rev-11");
    expect(successor.operation.retryOf).toBe(parent.id);
    for (const [key, value] of Object.entries(parent.operation)) {
      expect(successor.operation[key]).toEqual(value);
    }
    expect(successor.leaseOwner).toBeUndefined();
    expect(successor.attempt ?? 0).toBe(0);
    expect(successor.generation ?? 0).toBe(0);
    expect(f.engine.getWorkOrder(parent.id)).toEqual(terminal);
    expect(f.engine.listWorkOrders(f.scopeId)).toHaveLength(countBeforeRetry + 1);

    // Replay later returns the same successor and creates no second order.
    f.clock.now += 60_000;
    const replay = retry(f.engine, parent.id, f.creator);
    expect(replay.id).toBe(successor.id);
    expect(f.engine.listWorkOrders(f.scopeId)).toHaveLength(countBeforeRetry + 1);
    expect(f.engine.getWorkOrder(parent.id)).toEqual(terminal);

    // Matched recovery control: the successor gets a fresh bounded attempt
    // budget and completes, while the terminal parent stays failed.
    const first = f.engine.claimWorkOrder(successor.id, f.worker, 1_000);
    expect([first.status, first.generation, first.attempt]).toEqual(["claimed", 1, 1]);
    const done = f.engine.submitWorkOrder(
      successor.id,
      f.worker,
      { retried: true },
      first.generation,
    );
    expect(done.status).toBe("done");
    expect(f.engine.getWorkOrder(parent.id)).toEqual(terminal);
  });

  test("retry requires the original creator and refuses non-terminal or unregistered orders", () => {
    const f = fixture();
    const exhausted = f.engine.createWorkOrder(
      {
        scopeId: f.scopeId,
        kind: "reembed",
        operation: { target: "belief:b-signer" },
        inputRevision: "rev-signer",
      },
      f.creator,
    );
    const terminal = expireThreeAttempts(f, exhausted);
    const countBefore = f.engine.listWorkOrders(f.scopeId).length;

    // Same-signer guard: neither a foreign principal nor the worker may retry.
    for (const signer of [f.foreign, f.worker]) {
      expect(typeof errorCode(() => retry(f.engine, exhausted.id, signer))).toBe("string");
      expect(f.engine.listWorkOrders(f.scopeId)).toHaveLength(countBefore);
      expect(f.engine.getWorkOrder(exhausted.id)).toEqual(terminal);
    }

    // Permanent terminal failure is also a retryable terminal parent.
    const permanent = f.engine.createWorkOrder(
      {
        scopeId: f.scopeId,
        kind: "reembed",
        operation: { target: "belief:b-permanent" },
        inputRevision: "rev-permanent",
      },
      f.creator,
    );
    const permanentClaim = f.engine.claimWorkOrder(permanent.id, f.worker, 1_000);
    const permanentFailed = f.engine.failWorkOrder(
      permanent.id,
      f.worker,
      "permanent",
      false,
      permanentClaim.generation,
    );
    expect(permanentFailed.status).toBe("failed");
    const permanentRetry = retry(f.engine, permanent.id, f.creator);
    expect(permanentRetry.id).not.toBe(permanent.id);
    expect(permanentRetry.status).toBe("open");
    expect(permanentRetry.operation.retryOf).toBe(permanent.id);
    expect(f.engine.getWorkOrder(permanent.id)).toEqual(permanentFailed);

    // Creator retry of the exhausted parent succeeds once and links by id.
    const successor = retry(f.engine, exhausted.id, f.creator);
    expect(successor.id).not.toBe(exhausted.id);
    expect(successor.createdBy).toBe(f.creator.principalId);
    expect(successor.operation.retryOf).toBe(exhausted.id);

    // Open, live, cancelled, done and unregistered orders all refuse retry
    // without mutating the existing row or creating a successor.
    const open = f.engine.createWorkOrder(
      { scopeId: f.scopeId, kind: "reembed", operation: { target: "belief:b-open" } },
      f.creator,
    );
    expect(typeof errorCode(() => retry(f.engine, open.id, f.creator))).toBe("string");
    expect(f.engine.getWorkOrder(open.id)?.status).toBe("open");

    const live = f.engine.createWorkOrder(
      { scopeId: f.scopeId, kind: "reembed", operation: { target: "belief:b-live" } },
      f.creator,
    );
    const liveClaim = f.engine.claimWorkOrder(live.id, f.worker, 60_000);
    expect(typeof errorCode(() => retry(f.engine, live.id, f.creator))).toBe("string");
    expect(f.engine.getWorkOrder(live.id)).toEqual(liveClaim);

    const cancelled = f.engine.createWorkOrder(
      { scopeId: f.scopeId, kind: "reembed", operation: { target: "belief:b-cancel" } },
      f.creator,
    );
    const cancelledClaim = f.engine.claimWorkOrder(cancelled.id, f.worker, 60_000);
    const cancelledRow = f.engine.cancelWorkOrder(
      cancelled.id,
      f.worker,
      cancelledClaim.generation,
    );
    expect(cancelledRow.status).toBe("cancelled");
    expect(typeof errorCode(() => retry(f.engine, cancelled.id, f.creator))).toBe("string");
    expect(f.engine.getWorkOrder(cancelled.id)).toEqual(cancelledRow);

    const done = f.engine.createWorkOrder(
      { scopeId: f.scopeId, kind: "reembed", operation: { target: "belief:b-done" } },
      f.creator,
    );
    const doneClaim = f.engine.claimWorkOrder(done.id, f.worker, 60_000);
    const doneRow = f.engine.submitWorkOrder(
      done.id,
      f.worker,
      { ok: 1 },
      doneClaim.generation,
    );
    expect(doneRow.status).toBe("done");
    expect(typeof errorCode(() => retry(f.engine, done.id, f.creator))).toBe("string");
    expect(f.engine.getWorkOrder(done.id)).toEqual(doneRow);

    const countAfterGuards = f.engine.listWorkOrders(f.scopeId).length;
    expect(
      typeof errorCode(() => retry(f.engine, "wo_missing_live100_retry", f.creator)),
    ).toBe("string");
    expect(f.engine.listWorkOrders(f.scopeId)).toHaveLength(countAfterGuards);
  });
});
