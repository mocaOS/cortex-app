import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  syncConnectorSource,
  type ConnectorDeltaEvent,
  type ConnectorPlugin,
  type ConnectorSyncCursor,
  type ConnectorSyncOutcome,
} from "../src/index.ts";

/**
 * Independent positive consumer fixture for Wave 103 Lane 8 (Connector).
 *
 * The hermetic connector returns a COMPLETE authoritative enumeration on every
 * fetchDelta pass. Each emitted event carries explicit `sweepStatus: "complete"`
 * and `truncated: false`, so the engine may reconcile absence against prior
 * cursor state instead of requiring an explicit delete event.
 *
 * Scenario:
 * 1. Initial complete listing has three documents: keep-a.md, keep-b.md, gone.md.
 * 2. gone.md is genuinely deleted upstream; a later complete listing contains
 *    only keep-a.md and keep-b.md.
 * 3. The sync must withdraw gone.md exactly once, retain both surviving
 *    documents byte-for-byte (same active evidence ids), and mark the
 *    enumeration complete.
 * 4. A subsequent identical complete listing must not withdraw gone.md again.
 */

interface FixtureDoc {
  title: string;
  content: string;
}

interface FixtureState {
  docs: Map<string, FixtureDoc>;
}

function sourceUriFor(externalId: string): string {
  return `enum-fixture://acme/${externalId}`;
}

function createAuthoritativeEnumerationPlugin(
  state: FixtureState,
): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "enum-fixture",
    label: "Authoritative Enumeration Fixture",
    description: "Hermetic connector returning a complete authoritative listing",
    configSchema: [{ key: "root", label: "Root", type: "text", required: true }],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config.root !== "string" || config.root.length === 0) {
        throw new CortexError("invalid_request", "root is required");
      }
    },
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "fixture ok" };
    },
    async *fetchDelta(
      _config: Record<string, unknown>,
      _secrets: Record<string, string>,
      _cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      for (const [externalId, doc] of state.docs) {
        if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
        yield {
          kind: "upsert",
          doc: {
            externalId,
            sourceUri: sourceUriFor(externalId),
            title: doc.title,
            content: doc.content,
            contentHash: sha256Hex(doc.content),
            metadata: { kind: "enum-fixture", externalId },
          },
          // Authoritative enumeration marker: this is a complete, untruncated
          // listing of all upstream items in scope, not a partial delta.
          sweepStatus: "complete",
          truncated: false,
        };
      }
    },
  };
}

interface Harness {
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  sourceId: string;
  state: FixtureState;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

function setup(initialDocs: Record<string, FixtureDoc>): Harness {
  const state: FixtureState = { docs: new Map(Object.entries(initialDocs)) };
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:p103-fixture", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(
    engine.db,
    Buffer.from("p103-positive-fixture-key"),
    () => 1_700_000_000_000,
  );
  const registry = new ConnectorRegistry();
  registry.register(createAuthoritativeEnumerationPlugin(state));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "enum-fixture",
    scopeId,
    name: "Enumeration Fixture",
    config: { root: "/docs" },
  });
  return {
    engine,
    human,
    store,
    registry,
    scopeId,
    sourceId: source.id,
    state,
  };
}

function sync(harness: Harness): Promise<ConnectorSyncOutcome> {
  return syncConnectorSource({
    engine: harness.engine,
    signer: harness.human,
    store: harness.store,
    registry: harness.registry,
    sourceId: harness.sourceId,
  });
}

function tombstoneIds(engine: CortexEngine): string[] {
  return engine.db
    .prepare("SELECT id FROM tombstones ORDER BY seq")
    .all<{ id: string }>()
    .map((row) => row.id);
}

function tombstoneTargets(engine: CortexEngine): string[] {
  return engine.db
    .prepare("SELECT target_id FROM tombstones WHERE target_id IS NOT NULL ORDER BY seq")
    .all<{ target_id: string }>()
    .map((row) => row.target_id);
}

function expectEnumerationComplete(outcome: ConnectorSyncOutcome): void {
  expect(outcome.reconcilePlan).toBeDefined();
  const plan = outcome.reconcilePlan!;
  expect(plan.completeSweep).toBe(true);
  expect(plan.inferredDeletionBlocked).toBe(false);
  // Support both the baseline name (`completeSweep`) and an explicit
  // `enumerationComplete` flag if the reconciliation plan exposes one.
  const maybeExplicit = plan as unknown as { enumerationComplete?: boolean };
  if (maybeExplicit.enumerationComplete !== undefined) {
    expect(maybeExplicit.enumerationComplete).toBe(true);
  }
}

describe("p103-24 positive: complete enumeration withdraws an absent item once", () => {
  test("reconciles a genuine upstream deletion once, retains survivors, and marks enumeration complete", async () => {
    const harness = setup({
      "keep-a.md": { title: "Keep A", content: "# Keep A\n\nsurvivor alpha anchor" },
      "keep-b.md": { title: "Keep B", content: "# Keep B\n\nsurvivor beta anchor" },
      "gone.md": { title: "Gone", content: "# Gone\n\ndeleted upstream omega anchor" },
    });
    const { engine, scopeId } = harness;

    // First complete enumeration ingests all three documents.
    const initial = await sync(harness);
    expect(initial.itemsUpserted).toBe(3);
    expect(initial.itemsDeleted).toBe(0);
    expectEnumerationComplete(initial);

    const keepAUri = sourceUriFor("keep-a.md");
    const keepBUri = sourceUriFor("keep-b.md");
    const goneUri = sourceUriFor("gone.md");
    const keepAIds = engine.listEvidenceBySource(scopeId, keepAUri, 500).map((r) => r.id);
    const keepBIds = engine.listEvidenceBySource(scopeId, keepBUri, 500).map((r) => r.id);
    const goneIds = engine.listEvidenceBySource(scopeId, goneUri, 500).map((r) => r.id);
    expect(keepAIds.length).toBeGreaterThan(0);
    expect(keepBIds.length).toBeGreaterThan(0);
    expect(goneIds.length).toBeGreaterThan(0);
    const tombstonesBeforeDelete = tombstoneIds(engine);

    // Genuine upstream deletion: gone.md disappears from the authoritative listing.
    harness.state.docs.delete("gone.md");

    const reconciled = await sync(harness);
    expectEnumerationComplete(reconciled);
    expect(reconciled.itemsDeleted).toBe(1);
    expect(reconciled.itemsUpserted).toBe(0);
    expect(reconciled.itemsSkipped).toBe(2);
    expect(reconciled.reconcilePlan!.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 0,
      withdrawn: 1,
      deferred: 0,
      unchanged: 2,
    });
    const withdrawActions = reconciled.reconcilePlan!.actions.filter(
      (action) => action.kind === "withdraw",
    );
    expect(withdrawActions).toHaveLength(1);
    expect(withdrawActions[0]).toMatchObject({
      kind: "withdraw",
      externalId: "gone.md",
      sourceUri: goneUri,
    });
    expect(reconciled.reconcilePlan!.actions.some(
      (action) => action.kind === "defer_absence",
    )).toBe(false);

    // Absent item is withdrawn (no active evidence, evidence row no longer active).
    expect(engine.listEvidenceBySource(scopeId, goneUri, 500)).toHaveLength(0);
    for (const id of goneIds) {
      expect(engine.getEvidence(id)?.status).not.toBe("active");
    }

    // Surviving items are retained untouched: same active evidence ids and content.
    const keepAAfter = engine.listEvidenceBySource(scopeId, keepAUri, 500);
    const keepBAfter = engine.listEvidenceBySource(scopeId, keepBUri, 500);
    expect(keepAAfter.map((r) => r.id)).toEqual(keepAIds);
    expect(keepBAfter.map((r) => r.id)).toEqual(keepBIds);
    expect(keepAAfter.every((r) => r.status === "active")).toBe(true);
    expect(keepBAfter.every((r) => r.status === "active")).toBe(true);
    expect(keepAAfter.map((r) => String(r.content)).join("\n")).toContain(
      "survivor alpha anchor",
    );
    expect(keepBAfter.map((r) => String(r.content)).join("\n")).toContain(
      "survivor beta anchor",
    );

    // Cursor drops only the absent item.
    const cursorAfter = harness.store.getCursor(harness.sourceId);
    expect(Object.keys(cursorAfter.itemHashes).sort()).toEqual([
      "keep-a.md",
      "keep-b.md",
    ]);
    expect(cursorAfter.itemHashes["gone.md"]).toBeUndefined();
    expect(Object.keys(cursorAfter.itemSourceUris ?? {}).sort()).toEqual([
      "keep-a.md",
      "keep-b.md",
    ]);

    // The withdrawal happened once: exactly the absent document's chunk is tombstoned.
    const tombstonesAfterDelete = tombstoneIds(engine);
    expect(tombstonesAfterDelete.length).toBeGreaterThan(tombstonesBeforeDelete.length);
    const addedTombstones = new Set(
      tombstonesAfterDelete.filter((id) => !tombstonesBeforeDelete.includes(id)),
    );
    expect(addedTombstones.size).toBeGreaterThan(0);
    const addedTargets = new Set(tombstoneTargets(engine));
    for (const id of goneIds) {
      expect(addedTargets.has(id)).toBe(true);
    }

    // A repeat complete listing must not withdraw or tombstone gone.md again.
    const repeat = await sync(harness);
    expectEnumerationComplete(repeat);
    expect(repeat.itemsDeleted).toBe(0);
    expect(repeat.itemsUpserted).toBe(0);
    expect(repeat.itemsSkipped).toBe(2);
    expect(repeat.reconcilePlan!.counts).toEqual({
      recorded: 0,
      updated: 0,
      moved: 0,
      withdrawn: 0,
      deferred: 0,
      unchanged: 2,
    });
    expect(
      repeat.reconcilePlan!.actions.some((action) => action.kind === "withdraw"),
    ).toBe(false);
    expect(tombstoneIds(engine)).toEqual(tombstonesAfterDelete);
    expect(engine.listEvidenceBySource(scopeId, keepAUri, 500).map((r) => r.id)).toEqual(
      keepAIds,
    );
    expect(engine.listEvidenceBySource(scopeId, keepBUri, 500).map((r) => r.id)).toEqual(
      keepBIds,
    );
  });
});
