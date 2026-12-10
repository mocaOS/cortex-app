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

function setup(state: DemoState): Harness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:connectors", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("test-master-key"), () => 1_700_000_000_000);
  const registry = new ConnectorRegistry();
  registry.register(createDemoPlugin(state));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "acme/docs" } });
  return { engine, human, store, registry, scopeId, sourceId: source.id, state };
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
    expect(auditEntryCount(engine, "evidence.supersede")).toBeGreaterThan(0);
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
    const restored = chunkContaining(after, V1_OPERATE);
    expect(restored.status).toBe("active");
    expect(restored.id).not.toBe(v1Operate.id);
    expect(after.some((record) => String(record.content).includes(V2_OPERATE))).toBe(false);
    expect(engine.getEvidence(v2Operate.id)?.status).toBe("retracted");
    // Exactly one active Install chunk: no duplicate rows from the revert.
    expect(after.filter((record) => String(record.content).includes(V1_INSTALL))).toHaveLength(1);
    expect(tombstoneIds(engine)).toHaveLength(0);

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
    // Every chunk is refused by the immutable rejection ledger, and that is
    // surfaced instead of silently claiming a clean ingest.
    expect(blocked.itemsBlocked).toBeGreaterThan(0);
    expect(activeForSource(engine, scopeId, "demo://acme/1")).toHaveLength(0);
    expect(tombstoneIds(engine)).toHaveLength(1);

    // Even a forced full re-record (cursor wiped) never resurrects it.
    harness.store.saveCursor(harness.sourceId, { itemHashes: {} });
    const again = await sync(harness);
    expect(again.itemsBlocked).toBeGreaterThan(0);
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
    expect(activeForSource(engine, scopeId, uri).length).toBeGreaterThan(0);

    // Upstream briefly returns an empty body (e.g. a half-saved edit).
    harness.state.docs.set("1", { title: "Guide", content: "" });
    const cleared = await sync(harness);
    expect(cleared.itemsUpserted).toBe(1);
    expect(cleared.changedSourceUris).toEqual([uri]);
    expect(activeForSource(engine, scopeId, uri)).toHaveLength(0);
    expect(tombstoneIds(engine)).toHaveLength(0);

    // Restoring v1 verbatim must re-ingest as active evidence (an edit, not a ban).
    harness.state.docs.set("1", { title: "Guide", content: guide(V1_OPERATE) });
    const restored = await sync(harness);
    expect(restored.itemsBlocked).toBe(0);
    const after = activeForSource(engine, scopeId, uri);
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
    expect(activeForSource(engine, scopeId, uri).length).toBeGreaterThan(0);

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
});
