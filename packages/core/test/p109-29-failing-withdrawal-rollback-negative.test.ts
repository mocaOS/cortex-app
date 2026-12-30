/**
 * p109-29 negative consumer control — a failing withdrawal transaction leaves
 * zero FTS/vector/cache notifications or audit entries and keeps every record.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "../src/index.ts";
import type {
  FtsMutationEvent,
  FtsMutationListener,
  VectorMutationEvent,
  VectorMutationListener,
} from "../src/gateway.ts";
import { sectionClaimKey } from "../src/knowledge-pages.ts";

const NOW = 1_760_000_000_000;
const SLUG = "p109-29-managed-page";
const SECTION = "lanterns";
const CLAIM = sectionClaimKey(SLUG, SECTION);
const SOURCE_TEXT =
  "Source note: blue lanterns guide the archive along the winter route.";
const SECTION_TEXT = "blue lanterns guide the archive along the winter route.";
const QUERY = "blue lanterns archive winter route";
const EMBEDDER_ID = "embed:p109-29@8";
const TRIGGER = "p109_29_fail_withdrawal_audit";

type DbHandle = CortexEngine["writeGateway"]["db"];

const cleanups: Array<{ engine: CortexEngine; dir: string }> = [];
afterEach(() => {
  for (const { engine, dir } of cleanups.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const embedder: Embedder = {
  id: EMBEDDER_ID,
  dim: 8,
  async embed() {
    return new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]);
  },
  async embedBatch(texts: string[]) {
    return texts.map(() => new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]));
  },
};

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function databaseFingerprint(db: DbHandle): string {
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>()
    .map((row) => row.name);
  return JSON.stringify(
    names.map((name) => [name, db.prepare(`SELECT * FROM ${quoteIdent(name)}`).all()] as const),
  );
}

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
  evidenceId: string;
  beliefId: string;
}

async function openFixture(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p109-29-"));
  const engine = new CortexEngine({
    dbPath: join(dir, "cortex.db"),
    now: () => NOW,
    embedder,
  });
  cleanups.push({ engine, dir });
  const human = generateKeypair("human:p109-29", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { name: "p109-29 withdrawal", kind: "private" },
    human,
  ).id;
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: SOURCE_TEXT,
      sourceUri: "doc://p109-29/managed-section",
      sourceClass: "test",
    },
    human,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: CLAIM,
      content: SECTION_TEXT,
      derivedFrom: [evidence.id],
      quotes: [SECTION_TEXT],
      metadata: { pageOrigin: "managed", pageManaged: true },
    },
    human,
  );
  engine.writeGateway.run(
    `INSERT INTO learning_sections (scope_id, slug, section_key, fingerprint, belief_id)
     VALUES (?, ?, ?, ?, ?)`,
    [scopeId, SLUG, SECTION, "sha256:p109-29-fixture", belief.id],
  );
  return { engine, human, scopeId, evidenceId: evidence.id, beliefId: belief.id };
}

interface NotificationState {
  armed: boolean;
  ftsBegins: number;
  ftsRollbacks: number;
  ftsCommits: FtsMutationEvent[][];
  vectorBegins: number;
  vectorRollbacks: number;
  vectorCommits: VectorMutationEvent[][];
  recallInvalidationsAfterBegin: number;
  statsAtBegin?: ReturnType<CortexEngine["recallCacheStats"]>;
}

function instrumentNotifications(engine: CortexEngine) {
  const gateway = engine.writeGateway;
  const listeners = gateway as unknown as {
    ftsListener?: FtsMutationListener;
    vectorListener?: VectorMutationListener;
  };
  const originalFts = listeners.ftsListener;
  const originalVector = listeners.vectorListener;
  if (!originalFts || !originalVector) {
    throw new Error("expected engine FTS and vector mutation listeners");
  }
  const cache = (engine as unknown as {
    recallCache: {
      invalidateScope(scopeId?: string): number;
      invalidateAll(): number;
    };
  }).recallCache;
  const originalInvalidateScope = cache.invalidateScope.bind(cache);
  const originalInvalidateAll = cache.invalidateAll.bind(cache);
  const state: NotificationState = {
    armed: false,
    ftsBegins: 0,
    ftsRollbacks: 0,
    ftsCommits: [],
    vectorBegins: 0,
    vectorRollbacks: 0,
    vectorCommits: [],
    recallInvalidationsAfterBegin: 0,
  };
  cache.invalidateScope = (scopeId?: string) => {
    if (state.armed) state.recallInvalidationsAfterBegin += 1;
    return originalInvalidateScope(scopeId);
  };
  cache.invalidateAll = () => {
    if (state.armed) state.recallInvalidationsAfterBegin += 1;
    return originalInvalidateAll();
  };
  const onBegin = () => {
    state.armed = true;
    state.statsAtBegin = engine.recallCacheStats();
  };
  gateway.setFtsMutationListener({
    onBegin: () => {
      onBegin();
      state.ftsBegins += 1;
      originalFts.onBegin?.();
    },
    onCommit: (events) => {
      state.ftsCommits.push([...events]);
      originalFts.onCommit(events);
    },
    onRollback: () => {
      state.ftsRollbacks += 1;
      originalFts.onRollback?.();
    },
  });
  gateway.setVectorMutationListener({
    onBegin: () => {
      onBegin();
      state.vectorBegins += 1;
      originalVector.onBegin?.();
    },
    onCommit: (events) => {
      state.vectorCommits.push([...events]);
      originalVector.onCommit(events);
    },
    onRollback: () => {
      state.vectorRollbacks += 1;
      originalVector.onRollback?.();
    },
  });
  return {
    state,
    restore() {
      state.armed = false;
      gateway.setFtsMutationListener(originalFts);
      gateway.setVectorMutationListener(originalVector);
      cache.invalidateScope = originalInvalidateScope;
      cache.invalidateAll = originalInvalidateAll;
    },
  };
}

function stateSnapshot(engine: CortexEngine, fx: Fixture) {
  const gw = engine.writeGateway;
  return {
    evidence: gw.all(
      "SELECT id, status, expired_at, content, content_hash FROM evidence WHERE id = ?",
      [fx.evidenceId],
    ),
    belief: gw.all(
      "SELECT id, standing, expired_at, content, claim_key FROM beliefs WHERE id = ?",
      [fx.beliefId],
    ),
    evidenceFts: gw.all(
      "SELECT id, scope_id, content FROM evidence_fts WHERE id = ?",
      [fx.evidenceId],
    ),
    beliefFts: gw.all(
      "SELECT id, scope_id, content FROM belief_fts WHERE id = ?",
      [fx.beliefId],
    ),
    vectors: gw.all(
      `SELECT owner_id, owner_type, scope_id, embedder_id, dim
       FROM vectors WHERE owner_id IN (?, ?) ORDER BY owner_id`,
      [fx.evidenceId, fx.beliefId],
    ),
    learning: gw.all(
      `SELECT scope_id, slug, section_key, fingerprint, belief_id
       FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?`,
      [fx.scopeId, SLUG, SECTION],
    ),
    audit: gw.auditEntries(fx.scopeId),
    vectorLog: gw.all(
      `SELECT scope_id, index_gen, seq, op, target_id
       FROM vector_change_log WHERE scope_id = ? ORDER BY index_gen, seq`,
      [fx.scopeId],
    ),
  };
}

function installAuditFailure(gateway: CortexEngine["writeGateway"], entryType: string) {
  gateway.run(
    `CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON audit_log
     WHEN NEW.entry_type = '${entryType}'
     BEGIN SELECT RAISE(ABORT, 'p109-29 injected withdrawal failure'); END`,
  );
}

function dropAuditFailure(gateway: CortexEngine["writeGateway"]) {
  gateway.run(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
}

async function warmRecall(fx: Fixture) {
  const warm = await fx.engine.recall({ scopeId: fx.scopeId, query: QUERY, k: 5 });
  expect(warm.status).toBe("ok");
  expect(warm.items.some((item) => item.content.includes("blue lanterns"))).toBe(true);
  return warm;
}

describe("p109-29 counterexample 1: failing withholdManagedPageSection rolls back completely", () => {
  test("audit-trigger failure leaves zero notifications, zero cache invalidations, zero escaping audit and intact records", async () => {
    const fx = await openFixture();
    const warm = await warmRecall(fx);
    const beforeState = stateSnapshot(fx.engine, fx);
    const beforeFingerprint = databaseFingerprint(fx.engine.writeGateway.db);
    expect(beforeState.beliefFts.length).toBe(1);
    expect(beforeState.vectors.length).toBe(2);
    expect(fx.engine.vectorIndex.has(fx.beliefId)).toBe(true);
    expect(fx.engine.vectorIndex.has(fx.evidenceId)).toBe(true);
    const spy = instrumentNotifications(fx.engine);
    installAuditFailure(fx.engine.writeGateway, "page.section_withhold");
    try {
      expect(() =>
        fx.engine.withholdManagedPageSection(
          {
            scopeId: fx.scopeId,
            slug: SLUG,
            sectionKey: SECTION,
            beliefId: fx.beliefId,
            reason: "p109-29 forced rollback",
          },
          fx.human,
        ),
      ).toThrow(/p109-29 injected withdrawal failure/);
    } finally {
      dropAuditFailure(fx.engine.writeGateway);
    }

    expect(spy.state.ftsCommits).toEqual([]);
    expect(spy.state.vectorCommits).toEqual([]);
    expect(spy.state.ftsBegins).toBe(1);
    expect(spy.state.vectorBegins).toBe(1);
    expect(spy.state.ftsRollbacks).toBe(1);
    expect(spy.state.vectorRollbacks).toBe(1);
    expect(spy.state.recallInvalidationsAfterBegin).toBe(0);
    expect(fx.engine.recallCacheStats()).toEqual(spy.state.statsAtBegin as NonNullable<typeof spy.state.statsAtBegin>);

    expect(fx.engine.writeGateway.auditEntries(fx.scopeId).length).toBe(beforeState.audit.length);
    expect(databaseFingerprint(fx.engine.writeGateway.db)).toBe(beforeFingerprint);
    expect(stateSnapshot(fx.engine, fx)).toEqual(beforeState);
    expect(fx.engine.vectorIndex.has(fx.beliefId)).toBe(true);
    expect(fx.engine.vectorIndex.has(fx.evidenceId)).toBe(true);

    const afterRecall = await fx.engine.recall({ scopeId: fx.scopeId, query: QUERY, k: 5 });
    expect(afterRecall.status).toBe("ok");
    expect(afterRecall.items.map((item) => item.id)).toEqual(warm.items.map((item) => item.id));
    expect(afterRecall.items.some((item) => item.id === fx.beliefId)).toBe(true);
    spy.restore();
  });
});

describe("p109-29 counterexample 2: failing forget transaction rolls back completely", () => {
  test("audit-trigger failure after evidence/belief retraction emits zero notifications and restores every row", async () => {
    const fx = await openFixture();
    await warmRecall(fx);
    const beforeState = stateSnapshot(fx.engine, fx);
    const beforeFingerprint = databaseFingerprint(fx.engine.writeGateway.db);
    const spy = instrumentNotifications(fx.engine);
    installAuditFailure(fx.engine.writeGateway, "forget");
    try {
      expect(() =>
        fx.engine.forget(
          {
            evidenceId: fx.evidenceId,
            reason: "p109-29 forced rollback",
          },
          fx.human,
        ),
      ).toThrow(/p109-29 injected withdrawal failure/);
    } finally {
      dropAuditFailure(fx.engine.writeGateway);
    }

    expect(spy.state.ftsCommits).toEqual([]);
    expect(spy.state.vectorCommits).toEqual([]);
    expect(spy.state.ftsBegins).toBe(1);
    expect(spy.state.vectorBegins).toBe(1);
    expect(spy.state.ftsRollbacks).toBe(1);
    expect(spy.state.vectorRollbacks).toBe(1);
    expect(spy.state.recallInvalidationsAfterBegin).toBe(0);
    expect(fx.engine.recallCacheStats()).toEqual(spy.state.statsAtBegin as NonNullable<typeof spy.state.statsAtBegin>);

    expect(fx.engine.writeGateway.auditEntries(fx.scopeId).length).toBe(beforeState.audit.length);
    expect(databaseFingerprint(fx.engine.writeGateway.db)).toBe(beforeFingerprint);
    expect(stateSnapshot(fx.engine, fx)).toEqual(beforeState);
    expect(fx.engine.vectorIndex.has(fx.beliefId)).toBe(true);
    expect(fx.engine.vectorIndex.has(fx.evidenceId)).toBe(true);
    spy.restore();
  });
});

describe("p109-29 counterexample 3: nested savepoint rollback leaks no withdrawal deltas into outer commit", () => {
  test("a caught inner withdrawal failure leaves no FTS/vector/audit escape when the outer transaction commits", async () => {
    const fx = await openFixture();
    await warmRecall(fx);
    const beforeState = stateSnapshot(fx.engine, fx);
    const beforeFingerprint = databaseFingerprint(fx.engine.writeGateway.db);
    const spy = instrumentNotifications(fx.engine);
    installAuditFailure(fx.engine.writeGateway, "page.section_withhold");
    try {
      fx.engine.writeGateway.transaction(() => {
        try {
          fx.engine.withholdManagedPageSection(
            {
              scopeId: fx.scopeId,
              slug: SLUG,
              sectionKey: SECTION,
              beliefId: fx.beliefId,
              reason: "p109-29 nested forced rollback",
            },
            fx.human,
          );
          throw new Error("expected nested withdrawal to fail");
        } catch (error) {
          expect(String(error)).toContain("p109-29 injected withdrawal failure");
        }
      });
    } finally {
      dropAuditFailure(fx.engine.writeGateway);
    }

    const escapedFts = spy.state.ftsCommits
      .flat()
      .filter((event) => event.kind !== "clear" && event.id === fx.beliefId);
    const escapedVector = spy.state.vectorCommits
      .flat()
      .filter(
        (event) =>
          event.kind !== "clear" &&
          "ownerId" in event &&
          event.ownerId === fx.beliefId,
      );
    expect(escapedFts).toEqual([]);
    expect(escapedVector).toEqual([]);
    expect(spy.state.ftsRollbacks).toBe(0);
    expect(spy.state.vectorRollbacks).toBe(0);
    expect(databaseFingerprint(fx.engine.writeGateway.db)).toBe(beforeFingerprint);
    expect(fx.engine.writeGateway.auditEntries(fx.scopeId).length).toBe(beforeState.audit.length);
    expect(stateSnapshot(fx.engine, fx)).toEqual(beforeState);
    spy.restore();
  });
});

describe("p109-29 matched recovery controls: the same withdrawal commits cleanly when not interrupted", () => {
  test("uninterrupted withholdManagedPageSection emits one commit, writes one audit entry and removes projections", async () => {
    const fx = await openFixture();
    await warmRecall(fx);
    const spy = instrumentNotifications(fx.engine);
    const result = fx.engine.withholdManagedPageSection(
      {
        scopeId: fx.scopeId,
        slug: SLUG,
        sectionKey: SECTION,
        beliefId: fx.beliefId,
        reason: "p109-29 control",
      },
      fx.human,
    );
    expect(result.beliefId).toBe(fx.beliefId);
    expect(spy.state.ftsRollbacks).toBe(0);
    expect(spy.state.vectorRollbacks).toBe(0);
    expect(spy.state.ftsCommits).toHaveLength(1);
    expect(spy.state.vectorCommits).toHaveLength(1);
    expect(
      spy.state.ftsCommits[0]!.some(
        (event) =>
          event.table === "belief_fts" &&
          event.kind === "delete" &&
          event.id === fx.beliefId,
      ),
    ).toBe(true);
    expect(
      spy.state.vectorCommits[0]!.some(
        (event) => event.kind === "remove" && event.ownerId === fx.beliefId,
      ),
    ).toBe(true);

    const gw = fx.engine.writeGateway;
    const audit = gw.auditEntries(fx.scopeId);
    const withholdEntries = audit.filter((entry) => entry.entryType === "page.section_withhold");
    expect(withholdEntries).toHaveLength(1);
    expect(withholdEntries[0]!.targetId).toBe(fx.beliefId);
    expect(gw.get("SELECT standing, expired_at FROM beliefs WHERE id = ?", [fx.beliefId])).toEqual({
      standing: "retracted",
      expired_at: NOW,
    });
    expect(gw.all("SELECT id FROM belief_fts WHERE id = ?", [fx.beliefId])).toEqual([]);
    expect(gw.all("SELECT owner_id FROM vectors WHERE owner_id = ?", [fx.beliefId])).toEqual([]);
    expect(
      gw.all(
        "SELECT belief_id FROM learning_sections WHERE scope_id = ? AND slug = ? AND section_key = ?",
        [fx.scopeId, SLUG, SECTION],
      ),
    ).toEqual([]);
    expect(
      gw.all(
        "SELECT op, target_id FROM vector_change_log WHERE scope_id = ? AND target_id = ? ORDER BY index_gen, seq",
        [fx.scopeId, fx.beliefId],
      ).some((row: Record<string, unknown>) => row.op === "delete"),
    ).toBe(true);
    expect(fx.engine.vectorIndex.has(fx.beliefId)).toBe(false);
    const afterRecall = await fx.engine.recall({ scopeId: fx.scopeId, query: QUERY, k: 5 });
    expect(afterRecall.items.some((item) => item.id === fx.beliefId)).toBe(false);
    spy.restore();
  });

  test("uninterrupted forget commits one transaction, writes one forget audit entry and removes projections", async () => {
    const fx = await openFixture();
    await warmRecall(fx);
    const spy = instrumentNotifications(fx.engine);
    const result = fx.engine.forget(
      {
        evidenceId: fx.evidenceId,
        reason: "p109-29 control",
      },
      fx.human,
    );
    expect(result.retractedEvidenceIds).toContain(fx.evidenceId);
    expect(result.retractedBeliefIds).toContain(fx.beliefId);
    expect(spy.state.ftsRollbacks).toBe(0);
    expect(spy.state.vectorRollbacks).toBe(0);
    expect(spy.state.ftsCommits).toHaveLength(1);
    expect(spy.state.vectorCommits).toHaveLength(1);
    expect(
      spy.state.ftsCommits[0]!.some(
        (event) =>
          event.kind === "delete" &&
          (event.id === fx.evidenceId || event.id === fx.beliefId),
      ),
    ).toBe(true);
    expect(
      spy.state.vectorCommits[0]!.some(
        (event) =>
          event.kind === "remove" &&
          (event.ownerId === fx.evidenceId || event.ownerId === fx.beliefId),
      ),
    ).toBe(true);

    const gw = fx.engine.writeGateway;
    const forgetEntries = gw
      .auditEntries(fx.scopeId)
      .filter((entry) => entry.entryType === "forget");
    expect(forgetEntries).toHaveLength(1);
    expect(gw.get("SELECT status FROM evidence WHERE id = ?", [fx.evidenceId])).toEqual({
      status: "retracted",
    });
    expect(gw.get("SELECT standing FROM beliefs WHERE id = ?", [fx.beliefId])).toEqual({
      standing: "retracted",
    });
    expect(gw.all("SELECT id FROM evidence_fts WHERE id = ?", [fx.evidenceId])).toEqual([]);
    expect(gw.all("SELECT id FROM belief_fts WHERE id = ?", [fx.beliefId])).toEqual([]);
    expect(
      gw.all("SELECT owner_id FROM vectors WHERE owner_id IN (?, ?)", [
        fx.evidenceId,
        fx.beliefId,
      ]),
    ).toEqual([]);
    expect(fx.engine.vectorIndex.has(fx.evidenceId)).toBe(false);
    expect(fx.engine.vectorIndex.has(fx.beliefId)).toBe(false);
    const afterRecall = await fx.engine.recall({ scopeId: fx.scopeId, query: QUERY, k: 5 });
    expect(afterRecall.items.some((item) => item.id === fx.evidenceId || item.id === fx.beliefId)).toBe(false);
    spy.restore();
  });
});
