/**
 * Connector incremental sync — version-history-safe supersession.
 *
 * An edited connector document must retract its replaced chunks with
 * `engine.supersedeEvidence()` (an audited EDIT marker) instead of
 * `engine.forget()` (a permanent `OB-09` value ban), exactly like
 * `packages/feeders/src/github-sync.ts`. These tests prove the two properties
 * that matter and the one that must never break:
 *
 * 1. `v1 → v2` supersedes only the changed chunk: the unchanged chunk keeps its
 *    evidence row, vector and `enrichment_state` row; the replaced chunk is
 *    retracted with ZERO new tombstones and a signed `evidence.supersede`
 *    audit entry.
 * 2. `v1 → v2 → v1` re-ingests the reverted text cleanly (generation-scoped
 *    chunk id) and it is recallable again.
 * 3. `OB-09` still holds: a real `forget({ value })` tombstone blocks the text
 *    from ever being resurrected by a sync, and a true upstream DELETE still
 *    retracts through `forget()`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
  type EvidenceRecord,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  syncConnectorSource,
} from "../src/index.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorPlugin,
  ConnectorSyncCursor,
} from "../src/index.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

interface DemoDoc {
  title: string;
  content: string;
}

interface DemoState {
  docs: Map<string, DemoDoc>;
  deletes: string[];
}

/** Hermetic connector: the upstream state IS the in-memory map. */
function createDemoPlugin(state: DemoState): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "demo",
    label: "Demo",
    description: "Hermetic demo connector",
    configSchema: [{ key: "repo", label: "Repo", type: "text", required: true }],
    validateConfig(config: Record<string, unknown>): void {
      if (typeof config.repo !== "string" || config.repo.length === 0) {
        throw new CortexError("invalid_request", "repo is required");
      }
    },
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "demo ok" };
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
            sourceUri: `demo://acme/${externalId}`,
            title: doc.title,
            content: doc.content,
            contentHash: sha256Hex(doc.content),
            metadata: { kind: "demo", externalId },
          },
        };
      }
      if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
      for (const externalId of state.deletes) {
        yield { kind: "delete", externalId, sourceUri: `demo://acme/${externalId}` };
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
  state: DemoState;
}

function bootstrap(plugin: ConnectorPlugin<Record<string, unknown>>, state: DemoState): Harness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:connectors", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("test-master-key"), () => 1_700_000_000_000);
  const registry = new ConnectorRegistry();
  registry.register(plugin);
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: plugin.id,
    scopeId,
    name: "Demo",
    config: { repo: "acme/docs" },
  });
  return { engine, human, store, registry, scopeId, sourceId: source.id, state };
}

function setup(state: DemoState): Harness {
  return bootstrap(createDemoPlugin(state), state);
}

/**
 * Connector that yields one scripted event queue per sync call, so a single
 * sync can emit several versions of the SAME source URI (`[B, C, B]`).
 */
function scriptedPlugin(queue: ConnectorDeltaEvent[]): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "demo",
    label: "Demo",
    description: "Scripted demo connector",
    configSchema: [{ key: "repo", label: "Repo", type: "text", required: true }],
    validateConfig(): void {},
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "demo ok" };
    },
    async *fetchDelta(
      _config: Record<string, unknown>,
      _secrets: Record<string, string>,
      _cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      while (queue.length > 0) {
        if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
        yield queue.shift() as ConnectorDeltaEvent;
      }
    },
  };
}

function upsertEvent(externalId: string, content: string): ConnectorDeltaEvent {
  return {
    kind: "upsert",
    doc: {
      externalId,
      sourceUri: `demo://acme/${externalId}`,
      title: externalId,
      content,
      contentHash: sha256Hex(content),
      metadata: { kind: "demo", externalId },
    },
  };
}

function sync(harness: Harness) {
  return syncConnectorSource({
    engine: harness.engine,
    signer: harness.human,
    store: harness.store,
    registry: harness.registry,
    sourceId: harness.sourceId,
  });
}

function activeForSource(engine: CortexEngine, scopeId: string, sourceUri: string): EvidenceRecord[] {
  return engine.listEvidenceBySource(scopeId, sourceUri, 500);
}

function chunkContaining(records: EvidenceRecord[], marker: string): EvidenceRecord {
  const record = records.find((entry) => String(entry.content).includes(marker));
  expect(record).toBeDefined();
  return record as EvidenceRecord;
}

function tombstoneIds(engine: CortexEngine): string[] {
  return engine.db
    .prepare("SELECT id FROM tombstones ORDER BY seq")
    .all<{ id: string }>()
    .map((row) => row.id);
}

function auditEntryCount(engine: CortexEngine, entryType: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE entry_type = ?")
    .get<{ n: number }>(entryType);
  return Number(row?.n ?? 0);
}

/**
 * Counts the lazy per-source generation-count queries (`GROUP BY content_hash`)
 * a sync issues, by wrapping `db.prepare`. Proves a no-op sync runs zero
 * `evidence` queries and never decrypts the scope.
 */
function countGenerationQueries(engine: CortexEngine): { count: () => number } {
  const db = engine.db as unknown as { prepare(sql: string): unknown };
  const original = db.prepare;
  let count = 0;
  db.prepare = function (sql: string): unknown {
    if (sql.includes("GROUP BY content_hash")) count += 1;
    return original.call(db, sql);
  };
  cleanups.push(() => {
    db.prepare = original;
  });
  return { count: () => count };
}

/** Write the Tier D `enrichment_state` row a real enrichment pass would leave. */
function markEnriched(engine: CortexEngine, scopeId: string, record: EvidenceRecord): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO enrichment_state
       (evidence_id, scope_id, content_hash, model_id, entities_extracted,
        relations_extracted, beliefs_extracted, enriched_at)
       VALUES (?, ?, ?, 'test-w33-model', 2, 1, 0, ?)`,
    )
    .run(record.id, scopeId, record.contentHash, 1_700_000_000_000);
}

function enrichmentRowCount(engine: CortexEngine, scopeId: string, evidenceId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM enrichment_state WHERE evidence_id = ? AND scope_id = ?")
    .get<{ n: number }>(evidenceId, scopeId);
  return Number(row?.n ?? 0);
}

const V1_INSTALL = "Install paragraph about embeddings and vector search in the alpha connector.";
const V1_OPERATE = "Operate paragraph about lineage and graph conservation before the edit.";
const V2_OPERATE = "Operate paragraph about tombstone retraction after the edit.";

function guide(operate: string): string {
  return `# Guide\n\n## Install\n\n${V1_INSTALL}\n\n## Operate\n\n${operate}\n`;
}

describe("connector sync supersession", () => {
  test("an edit retains unchanged chunks (id + enrichment_state) and supersedes only the changed chunk", async () => {
    const harness = setup({ docs: new Map([["1", { title: "Guide", content: guide(V1_OPERATE) }]]), deletes: [] });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    const first = await sync(harness);
    expect(first.itemsUpserted).toBe(1);
    expect(first.changedSourceUris).toEqual([uri]);

    const before = activeForSource(engine, scopeId, uri);
    expect(before).toHaveLength(2);
    const installChunk = chunkContaining(before, V1_INSTALL);
    const operateChunk = chunkContaining(before, V1_OPERATE);
    expect(installChunk.id).not.toBe(operateChunk.id);
    // A real enrichment pass left a Tier D row for every chunk.
    markEnriched(engine, scopeId, installChunk);
    markEnriched(engine, scopeId, operateChunk);
    expect(enrichmentRowCount(engine, scopeId, installChunk.id)).toBe(1);
    expect(enrichmentRowCount(engine, scopeId, operateChunk.id)).toBe(1);
    expect(tombstoneIds(engine)).toHaveLength(0);

    // v2: only the Operate section changes; Install is byte-identical.
    harness.state.docs.set("1", { title: "Guide", content: guide(V2_OPERATE) });
    const edited = await sync(harness);
    expect(edited.itemsUpserted).toBe(1);
    expect(edited.itemsBlocked).toBe(0);
    expect(edited.changedSourceUris).toEqual([uri]);

    const after = activeForSource(engine, scopeId, uri);
    expect(after).toHaveLength(2);
    // Unchanged chunk: identical evidence id, still active, enrichment intact.
    expect(after.map((record) => record.id)).toContain(installChunk.id);
    expect(engine.getEvidence(installChunk.id)?.status).toBe("active");
    expect(enrichmentRowCount(engine, scopeId, installChunk.id)).toBe(1);
    // Changed chunk: superseded (retracted) and its provenance scrubbed.
    expect(engine.getEvidence(operateChunk.id)?.status).toBe("retracted");
    expect(enrichmentRowCount(engine, scopeId, operateChunk.id)).toBe(0);
    // The replacement chunk is active and recallable; no tombstone was written.
    const replacement = chunkContaining(after, V2_OPERATE);
    expect(replacement.status).toBe("active");
    expect(after.some((record) => String(record.content).includes(V1_OPERATE))).toBe(false);
    expect(tombstoneIds(engine)).toHaveLength(0);
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(1);
    expect(auditEntryCount(engine, "forget")).toBe(0);

    const recalled = await engine.recall({ scopeId, query: "tombstone retraction edit", k: 5 });
    expect(recalled.items.some((item) => item.content.includes(V2_OPERATE))).toBe(true);
  });

  test("a v1 -> v2 -> v1 revert re-ingests the reverted text and supersedes v2", async () => {
    const harness = setup({ docs: new Map([["1", { title: "Guide", content: guide(V1_OPERATE) }]]), deletes: [] });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    await sync(harness);
    const v1Operate = chunkContaining(activeForSource(engine, scopeId, uri), V1_OPERATE);

    harness.state.docs.set("1", { title: "Guide", content: guide(V2_OPERATE) });
    const edited = await sync(harness);
    expect(edited.itemsUpserted).toBe(1);
    const v2Operate = chunkContaining(activeForSource(engine, scopeId, uri), V2_OPERATE);
    expect(engine.getEvidence(v1Operate.id)?.status).toBe("retracted");
    // Supersession writes no OB-09 tombstone, which is what makes the revert possible.
    expect(tombstoneIds(engine)).toHaveLength(0);

    // Revert to v1 verbatim: the old row still owns the derived content id, so a
    // naive re-record would be swallowed as a duplicate. The generation-scoped
    // id re-records it as fresh active evidence.
    harness.state.docs.set("1", { title: "Guide", content: guide(V1_OPERATE) });
    const reverted = await sync(harness);
    expect(reverted.itemsUpserted).toBe(1);
    expect(reverted.itemsBlocked).toBe(0);
    expect(reverted.changedSourceUris).toEqual([uri]);

    const after = activeForSource(engine, scopeId, uri);
    expect(after).toHaveLength(2);
    const restored = chunkContaining(after, V1_OPERATE);
    expect(restored.status).toBe("active");
    expect(restored.id).not.toBe(v1Operate.id);
    expect(after.some((record) => String(record.content).includes(V2_OPERATE))).toBe(false);
    expect(engine.getEvidence(v2Operate.id)?.status).toBe("retracted");
    // Exactly one active Install chunk: no duplicate rows from the revert.
    expect(after.filter((record) => String(record.content).includes(V1_INSTALL))).toHaveLength(1);
    expect(tombstoneIds(engine)).toHaveLength(0);
    // v1 -> v2 superseded v1's Operate chunk, v2 -> v1 superseded v2's: exactly 2.
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(2);

    const recalled = await engine.recall({ scopeId, query: "lineage graph conservation", k: 5 });
    expect(recalled.items.some((item) => item.content.includes(V1_OPERATE))).toBe(true);
  });

  test("OB-09 still holds: an explicit forget() tombstone blocks the synced text from resurrecting", async () => {
    const harness = setup({ docs: new Map(), deletes: [] });
    const { engine, scopeId, human } = harness;
    const bannedText = "GDPR banned sentence that must never resurrect into recall.";

    engine.forget({ scopeId, value: bannedText, reason: "gdpr" }, human);
    expect(tombstoneIds(engine)).toHaveLength(1);

    harness.state.docs.set("1", { title: "Banned", content: bannedText });
    const blocked = await sync(harness);
    // The one chunk is refused by the immutable rejection ledger, and that is
    // surfaced instead of silently claiming a clean ingest.
    expect(blocked.itemsBlocked).toBe(1);
    expect(blocked.changedSourceUris).toEqual([]);
    expect(activeForSource(engine, scopeId, "demo://acme/1")).toHaveLength(0);
    expect(tombstoneIds(engine)).toHaveLength(1);

    // Even a forced full re-record (cursor wiped) never resurrects it.
    harness.store.saveCursor(harness.sourceId, { itemHashes: {} });
    const again = await sync(harness);
    expect(again.itemsBlocked).toBe(1);
    expect(activeForSource(engine, scopeId, "demo://acme/1")).toHaveLength(0);
    expect(tombstoneIds(engine)).toHaveLength(1);
  });

  test("changedSourceUris lists only documents whose chunks actually changed", async () => {
    const harness = setup({
      docs: new Map([
        ["1", { title: "One", content: "# One\n\nFirst document about invoices." }],
        ["2", { title: "Two", content: "# Two\n\nSecond document about receipts." }],
      ]),
      deletes: [],
    });
    const { engine, scopeId } = harness;

    const initial = await sync(harness);
    expect(initial.changedSourceUris.sort()).toEqual(["demo://acme/1", "demo://acme/2"]);
    const untouched = activeForSource(engine, scopeId, "demo://acme/2").map((record) => record.id);

    // Only document 1 changes; document 2 stays byte-identical.
    harness.state.docs.set("1", { title: "One", content: "# One\n\nFirst document about invoices, revised." });
    const edited = await sync(harness);
    expect(edited.itemsSkipped).toBe(1);
    expect(edited.itemsUpserted).toBe(1);
    expect(edited.changedSourceUris).toEqual(["demo://acme/1"]);
    expect(activeForSource(engine, scopeId, "demo://acme/2").map((record) => record.id)).toEqual(untouched);

    // A no-op sync reports no changed URIs at all.
    const quiet = await sync(harness);
    expect(quiet.itemsSkipped).toBe(2);
    expect(quiet.changedSourceUris).toEqual([]);
  });

  test("a temporarily cleared document supersedes instead of banning, so a restore re-ingests", async () => {
    const harness = setup({ docs: new Map([["1", { title: "Guide", content: guide(V1_OPERATE) }]]), deletes: [] });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    await sync(harness);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(2);

    // Upstream briefly returns an empty body (e.g. a half-saved edit).
    harness.state.docs.set("1", { title: "Guide", content: "" });
    const cleared = await sync(harness);
    expect(cleared.itemsUpserted).toBe(1);
    expect(cleared.changedSourceUris).toEqual([uri]);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(0);
    expect(tombstoneIds(engine)).toHaveLength(0);
    // Both chunks were superseded, never banned.
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(2);

    // Restoring v1 verbatim must re-ingest as active evidence (an edit, not a ban).
    harness.state.docs.set("1", { title: "Guide", content: guide(V1_OPERATE) });
    const restored = await sync(harness);
    expect(restored.itemsBlocked).toBe(0);
    const after = activeForSource(engine, scopeId, uri);
    expect(after).toHaveLength(2);
    expect(after.some((record) => String(record.content).includes(V1_OPERATE))).toBe(true);
    expect(after.some((record) => String(record.content).includes(V1_INSTALL))).toBe(true);
    expect(tombstoneIds(engine)).toHaveLength(0);
  });

  test("a true upstream delete still retracts through forget() and stays tombstoned", async () => {
    const harness = setup({
      docs: new Map([["1", { title: "One", content: "# One\n\nDeletable connector document about zebrafish." }]]),
      deletes: [],
    });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    await sync(harness);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(1);

    harness.state.docs.delete("1");
    harness.state.deletes = ["1"];
    const deleted = await sync(harness);
    expect(deleted.itemsDeleted).toBe(1);
    expect(deleted.changedSourceUris).toEqual([]);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(0);
    // A delete IS a ban: exactly one value tombstone, no supersede marker.
    expect(tombstoneIds(engine)).toHaveLength(1);
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(0);

    const recalled = await engine.recall({ scopeId, query: "zebrafish deletable", k: 5 });
    expect(recalled.items.some((item) => item.content.includes("zebrafish"))).toBe(false);
  });

  test("generation counter advances for generation-0 chunks: one sync emitting [B, C, B] keeps B", async () => {
    // F1 regression: the counter used to return BEFORE bumping for generation 0,
    // so the second `B` reused the derived id of the just-retracted first `B`
    // and recordEvidenceBatch() silently swallowed it as a duplicate.
    const queue: ConnectorDeltaEvent[] = [];
    const harness = bootstrap(scriptedPlugin(queue), { docs: new Map(), deletes: [] });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    queue.push(upsertEvent("1", "# Doc\n\nVersion A about alpha."));
    await sync(harness);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(1);

    queue.push(upsertEvent("1", "# Doc\n\nVersion B about beta."));
    queue.push(upsertEvent("1", "# Doc\n\nVersion C about gamma."));
    queue.push(upsertEvent("1", "# Doc\n\nVersion B about beta."));
    const churned = await sync(harness);
    expect(churned.itemsUpserted).toBe(3);
    expect(churned.itemsBlocked).toBe(0);
    // B (gen 0), C (gen 0) and the re-queued B (gen 1) all really recorded.
    expect(churned.evidenceCount).toBe(3);

    const after = activeForSource(engine, scopeId, uri);
    expect(after).toHaveLength(1);
    expect(String(after[0]?.content)).toContain("Version B about beta.");
    expect(String(after[0]?.content)).not.toContain("Version C");
    const recalled = await engine.recall({ scopeId, query: "Version B beta", k: 5 });
    expect(recalled.items.some((item) => item.content.includes("Version B about beta."))).toBe(true);
    // A, B and C were each superseded once; B's second recording is active.
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(3);
    expect(tombstoneIds(engine)).toHaveLength(0);
  });

  test("multi-cycle v1 -> v2 -> v1 -> v2 -> v1 keeps exactly one active version each time", async () => {
    const harness = setup({ docs: new Map([["1", { title: "Guide", content: guide(V1_OPERATE) }]]), deletes: [] });
    const { engine, scopeId } = harness;
    const uri = "demo://acme/1";

    await sync(harness);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(2);

    for (const operate of [V2_OPERATE, V1_OPERATE, V2_OPERATE, V1_OPERATE]) {
      harness.state.docs.set("1", { title: "Guide", content: guide(operate) });
      const result = await sync(harness);
      expect(result.itemsUpserted).toBe(1);
      expect(result.itemsBlocked).toBe(0);
      expect(result.changedSourceUris).toEqual([uri]);

      const active = activeForSource(engine, scopeId, uri);
      expect(active).toHaveLength(2);
      expect(active.filter((record) => String(record.content).includes(V1_INSTALL))).toHaveLength(1);
      expect(active.some((record) => String(record.content).includes(V1_OPERATE))).toBe(
        operate === V1_OPERATE,
      );
      expect(active.some((record) => String(record.content).includes(V2_OPERATE))).toBe(
        operate === V2_OPERATE,
      );
    }

    // Four edits superseded exactly one chunk each; nothing was ever banned.
    expect(auditEntryCount(engine, "evidence.supersede")).toBe(4);
    expect(auditEntryCount(engine, "forget")).toBe(0);
    expect(tombstoneIds(engine)).toHaveLength(0);
    const recalled = await engine.recall({ scopeId, query: "lineage graph conservation", k: 5 });
    expect(recalled.items.some((item) => item.content.includes(V1_OPERATE))).toBe(true);
  });

  test("generation counts load lazily: a no-op sync issues zero evidence queries", async () => {
    const harness = setup({
      docs: new Map([
        ["1", { title: "One", content: "# One\n\nFirst document about invoices." }],
        ["2", { title: "Two", content: "# Two\n\nSecond document about receipts." }],
      ]),
      deletes: [],
    });
    const { engine } = harness;
    const probe = countGenerationQueries(engine);

    const first = await sync(harness);
    expect(first.itemsUpserted).toBe(2);
    // Exactly one lightweight COUNT per source URI that records chunks.
    expect(probe.count()).toBe(2);

    const before = probe.count();
    const quiet = await sync(harness);
    expect(quiet.itemsSkipped).toBe(2);
    expect(quiet.itemsUpserted).toBe(0);
    expect(quiet.changedSourceUris).toEqual([]);
    // A skipped item never touches `evidence`: no decryption scan, no count.
    expect(probe.count()).toBe(before);

    // Only the document that changed pays for one count query.
    harness.state.docs.set("1", { title: "One", content: "# One\n\nFirst document about invoices, revised." });
    const edited = await sync(harness);
    expect(edited.itemsUpserted).toBe(1);
    expect(probe.count()).toBe(before + 1);
  });
});
