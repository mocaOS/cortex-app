import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  openDatabase,
} from "@mocaos/cortex-core";
import { createCortexHttpServer } from "../src/index.ts";
import {
  computeLearningReadiness,
  readLearningReadiness,
} from "../src/p97-learning-readiness.ts";

const NOW = 1_800_000_000_000;
const base = { nowMs: NOW, queuedAgesMs: [] as readonly number[], lastSuccessfulDrainMs: null as number | null,
  terminalFailures: 0, dirtySections: 0, nextRetryAtMs: null as number | null };

describe("p97 learning readiness negative — stalled learning cannot report current state", () => {
  test("healthy drain reports ready with content-free nulls", () => {
    const result = computeLearningReadiness({ ...base, lastSuccessfulDrainMs: NOW - 2_000, dirtySections: 3 });
    expect(result.schema).toBe("cortex/p97-learning-readiness@1");
    expect(result.ready).toBe(true);
    expect(result.state).toBe("ready");
    expect(result.oldestQueuedAgeMs).toBeNull();
    expect(result.lastSuccessfulDrainMs).toBe(NOW - 2_000);
    expect(result.terminalFailures).toBe(0);
    expect(result.dirtySections).toBe(3);
    expect(result.nextRetryAtMs).toBeNull();
    expect(result.reasons).toEqual([]);
  });

  test("stalled backlog degrades past default and custom thresholds", () => {
    const stalled = computeLearningReadiness({ ...base, queuedAgesMs: [250, 30_001], lastSuccessfulDrainMs: NOW - 90_000,
      dirtySections: 1, nextRetryAtMs: NOW + 5_000 });
    expect(stalled.ready).toBe(false);
    expect(stalled.state).toBe("degraded");
    expect(stalled.oldestQueuedAgeMs).toBe(30_001);
    expect(stalled.nextRetryAtMs).toBe(NOW + 5_000);
    expect(stalled.dirtySections).toBe(1);
    expect(stalled.reasons.length).toBeGreaterThan(0);
    expect(stalled.reasons.every((r) => typeof r === "string" && r.length > 0 && r.length <= 120)).toBe(true);
    expect(JSON.stringify(stalled)).not.toContain(tmpdir());
    const tight = computeLearningReadiness({ ...base, queuedAgesMs: [1_500], lastSuccessfulDrainMs: NOW - 500,
      staleThresholdMs: 1_000 });
    expect(tight.ready).toBe(false);
    expect(tight.state).toBe("degraded");
    expect(tight.oldestQueuedAgeMs).toBe(1_500);
  });

  test("terminal failures with stalled drain degrade even without queued work", () => {
    const result = computeLearningReadiness({ ...base, lastSuccessfulDrainMs: NOW - 120_000, terminalFailures: 2 });
    expect(result.ready).toBe(false);
    expect(result.state).toBe("degraded");
    expect(result.terminalFailures).toBe(2);
    expect(result.oldestQueuedAgeMs).toBeNull();
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("unknown observations stay null and never zero or ready", () => {
    const empty = computeLearningReadiness(base);
    expect(empty.ready).toBe(false);
    expect(empty.state).toBe("unknown");
    expect(empty.oldestQueuedAgeMs).toBeNull();
    expect(empty.lastSuccessfulDrainMs).toBeNull();
    expect(empty.nextRetryAtMs).toBeNull();
    const queuedNoDrain = computeLearningReadiness({ ...base, queuedAgesMs: [100] });
    expect(queuedNoDrain.ready).toBe(false);
    expect(queuedNoDrain.state).toBe("unknown");
    expect(queuedNoDrain.oldestQueuedAgeMs).toBe(100);
    expect(queuedNoDrain.lastSuccessfulDrainMs).toBeNull();
  });

  test("unavailable work_orders stays unknown with null counts, never fabricated zeros", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec(
        "CREATE TABLE learning_drain_state (scope_id TEXT PRIMARY KEY, last_successful_drain_ms INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
      );
      db.prepare("INSERT INTO learning_drain_state VALUES (?, ?, ?)").run(
        "scope:no-work-orders",
        NOW - 1_000,
        NOW - 1_000,
      );
      const result = readLearningReadiness({
        db,
        scopeIds: ["scope:no-work-orders"],
        nowMs: NOW,
      });
      expect(result.ready).toBe(false);
      expect(result.state).toBe("unknown");
      expect(result.terminalFailures).toBeNull();
      expect(result.dirtySections).toBeNull();
      expect(result.reasons).toContain("work_orders_unavailable");
    } finally {
      db.close();
    }
  });

  test("unreadable work_orders stays unknown with null counts, never fabricated zeros", () => {
    const db = openDatabase(":memory:");
    try {
      db.exec("CREATE TABLE work_orders (scope_id TEXT)");
      db.exec(
        "CREATE TABLE learning_drain_state (scope_id TEXT PRIMARY KEY, last_successful_drain_ms INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
      );
      db.prepare("INSERT INTO learning_drain_state VALUES (?, ?, ?)").run(
        "scope:broken-work-orders",
        NOW - 1_000,
        NOW - 1_000,
      );
      const result = readLearningReadiness({
        db,
        scopeIds: ["scope:broken-work-orders"],
        nowMs: NOW,
      });
      expect(result.ready).toBe(false);
      expect(result.state).toBe("unknown");
      expect(result.terminalFailures).toBeNull();
      expect(result.dirtySections).toBeNull();
      expect(result.reasons).toContain("work_orders_unavailable");
    } finally {
      db.close();
    }
  });

  test("health readiness degrades as the clock crosses threshold with zero writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p97-ready-server-"));
    let now = NOW;
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
    let server: ReturnType<typeof createCortexHttpServer> | undefined;
    try {
      const signer = generateKeypair("human:p97-ready-server", "human");
      engine.registerPrincipal(signer);
      const scopeId = "scope:p97-ready-server";
      engine.createScope({ id: scopeId, name: "ready-server", kind: "team" }, signer);
      const order = engine.createWorkOrder(
        { scopeId, kind: "learning.consolidate", operation: { target: "ev-1" } },
        signer,
      );
      engine.writeGateway.run("UPDATE work_orders SET status = 'failed' WHERE id = ?", [order.id]);
      engine.writeGateway.run(
        "CREATE TABLE IF NOT EXISTS learning_drain_state (scope_id TEXT PRIMARY KEY, last_successful_drain_ms INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
      );
      engine.writeGateway.run(
        "INSERT OR REPLACE INTO learning_drain_state (scope_id, last_successful_drain_ms, updated_at) VALUES (?, ?, ?)",
        [scopeId, NOW - 1_000, NOW - 1_000],
      );
      server = createCortexHttpServer(engine, signer, {
        host: "127.0.0.1",
        defaultScopeId: DEFAULT_PRIVATE_SCOPE_ID,
        dataDir: dir,
      });
      const getHealth = async () => {
        const response = await server!.handle(
          new Request("http://127.0.0.1/health", { method: "GET" }),
        );
        const text = await response.text();
        return JSON.parse(text) as {
          learningReadiness: { ready: boolean; state: string; reasons: string[] };
        };
      };
      const totalChanges = () =>
        Number((engine.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
      const baseline = totalChanges();
      const fresh = await getHealth();
      expect(fresh.learningReadiness.ready).toBe(true);
      expect(fresh.learningReadiness.state).toBe("ready");
      now += 60_000;
      const stalled = await getHealth();
      expect(stalled.learningReadiness.ready).toBe(false);
      expect(stalled.learningReadiness.state).toBe("degraded");
      expect(stalled.learningReadiness.reasons).toContain("terminal_failures_with_stalled_drain");
      expect(totalChanges() - baseline).toBe(0);
    } finally {
      if (server !== undefined) await server.close().catch(() => undefined);
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
