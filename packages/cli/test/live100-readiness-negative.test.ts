import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { readLearningReadiness } from "../src/p97-learning-readiness.ts";

const NOW = 1_800_000_000_000;
const STALE_MS = 10_000;
const READY_SCOPE = "scope:live100-readiness-ready-a";
const STALLED_SCOPE = "scope:live100-readiness-stalled-b";
const EXPIRED_SCOPE = "scope:live100-readiness-expired-c";
const UNKNOWN_SCOPE = "scope:live100-readiness-unknown-d";

function totalChanges(engine: CortexEngine): number {
  const row = engine.db
    .prepare("SELECT total_changes() AS n")
    .get() as { n: number | bigint };
  return Number(row.n);
}

function createFixture() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live100-readiness-negative-"));
  let clock = NOW;
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: () => clock,
  });
  const signer = generateKeypair("human:live100-readiness-negative", "human");
  engine.registerPrincipal(signer);
  for (const [id, name] of [
    [READY_SCOPE, "ready-a"],
    [STALLED_SCOPE, "stalled-b"],
    [EXPIRED_SCOPE, "expired-c"],
    [UNKNOWN_SCOPE, "unknown-d"],
  ] as const) {
    engine.createScope({ id, name, kind: "team" }, signer);
  }

  engine.writeGateway.run(
    `CREATE TABLE IF NOT EXISTS learning_drain_state (
       scope_id TEXT PRIMARY KEY,
       last_successful_drain_ms INTEGER NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
  );
  const setDrain = (scopeId: string, atMs: number): void => {
    engine.writeGateway.run(
      `INSERT OR REPLACE INTO learning_drain_state
         (scope_id, last_successful_drain_ms, updated_at)
       VALUES (?, ?, ?)`,
      [scopeId, atMs, atMs],
    );
  };
  setDrain(READY_SCOPE, NOW - 1_000);
  setDrain(STALLED_SCOPE, NOW - 120_000);
  setDrain(EXPIRED_SCOPE, NOW - 1_000);

  // Scope C: a claimed learning order whose lease expired before NOW while the
  // drain watermark is fresh. It is due work and cannot report ready.
  clock = NOW - 120_000;
  const expiredOrder = engine.createWorkOrder(
    {
      scopeId: EXPIRED_SCOPE,
      kind: "learning.consolidate",
      operation: { target: "ev-c" },
    },
    signer,
  );
  clock = NOW - 60_000;
  engine.claimWorkOrder(expiredOrder.id, signer, 1_000);
  clock = NOW;

  // Scope B: one terminal learning failure while its drain watermark is stale.
  const failedOrder = engine.createWorkOrder(
    {
      scopeId: STALLED_SCOPE,
      kind: "learning.consolidate",
      operation: { target: "ev-b" },
    },
    signer,
  );
  const failedClaim = engine.claimWorkOrder(failedOrder.id, signer, 30_000);
  engine.failWorkOrder(
    failedOrder.id,
    signer,
    "learning.test_terminal",
    false,
    failedClaim.generation,
  );

  return {
    dir,
    engine,
    signer,
    expiredOrderId: expiredOrder.id,
    read: (scopeIds: readonly string[]) =>
      readLearningReadiness({
        db: engine.db,
        scopeIds,
        nowMs: NOW,
        staleThresholdMs: STALE_MS,
      }),
  };
}

describe("live100 learning readiness negative — fresh A cannot hide stalled B or an expired claim", () => {
  test("fresh A alone is ready, terminal and stalled B is degraded, and A+B reduces to degraded", () => {
    const fixture = createFixture();
    try {
      const changesBefore = totalChanges(fixture.engine);

      const a = fixture.read([READY_SCOPE]);
      expect(a.ready).toBe(true);
      expect(a.state).toBe("ready");

      const b = fixture.read([STALLED_SCOPE]);
      expect(b.ready).toBe(false);
      expect(b.state).toBe("degraded");

      const combined = fixture.read([READY_SCOPE, STALLED_SCOPE]);
      expect(combined.ready).toBe(false);
      expect(combined.state).toBe("degraded");
      expect(combined.reasons.length).toBeGreaterThan(0);
      expect(JSON.stringify(combined)).not.toContain(READY_SCOPE);
      expect(JSON.stringify(combined)).not.toContain(STALLED_SCOPE);
      expect(JSON.stringify(combined)).not.toContain(tmpdir());

      // Readiness reads remain write-free.
      expect(totalChanges(fixture.engine)).toBe(changesBefore);
    } finally {
      fixture.engine.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("an expired claim is due and degraded, while reclaiming it to a live lease restores ready", () => {
    const fixture = createFixture();
    try {
      const expired = fixture.read([EXPIRED_SCOPE]);
      expect(expired.ready).toBe(false);
      expect(expired.state).toBe("degraded");
      expect(expired.reasons.length).toBeGreaterThan(0);

      // Matched recovery control: an unexpired, current lease is not due work.
      const reclaimed = fixture.engine.claimWorkOrder(
        fixture.expiredOrderId,
        fixture.signer,
        30_000,
      );
      expect(reclaimed.status).toBe("claimed");
      expect(reclaimed.generation).toBe(2);
      expect(reclaimed.leaseExpiresAt).toBe(NOW + 30_000);

      const recovered = fixture.read([EXPIRED_SCOPE]);
      expect(recovered.ready).toBe(true);
      expect(recovered.state).toBe("ready");
      expect(recovered.reasons).toEqual([]);
    } finally {
      fixture.engine.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });

  test("no observed progress is unknown, and fresh A cannot hide unknown D", () => {
    const fixture = createFixture();
    try {
      const unknown = fixture.read([UNKNOWN_SCOPE]);
      expect(unknown.ready).toBe(false);
      expect(unknown.state).toBe("unknown");
      expect(unknown.lastSuccessfulDrainMs).toBeNull();
      expect(unknown.oldestQueuedAgeMs).toBeNull();

      const combined = fixture.read([READY_SCOPE, UNKNOWN_SCOPE]);
      expect(combined.ready).toBe(false);
      expect(combined.state).toBe("unknown");

      const empty = fixture.read([]);
      expect(empty.ready).toBe(false);
      expect(empty.state).toBe("unknown");
    } finally {
      fixture.engine.close();
      rmSync(fixture.dir, { recursive: true, force: true });
    }
  });
});
