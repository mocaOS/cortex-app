/**
 * Wave 77 end-to-end integration — versioned documents, revision-aware
 * citations, conservative connector sweeps with source freshness, and
 * commit-time withdrawal cascades on a real CortexEngine + SQLite store.
 */

import { describe, expect, test } from "bun:test";

import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

import {
  CortexEngine,
  buildVerifiedRevisionCitation,
  extractEvidenceLocator,
  generateKeypair,
  propagateSourceWithdrawalAtCommit,
  sha256Hex,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  TOOL_DEFINITIONS,
  pruneToolSchemaDefs,
  runTool,
} from "@mocaos/cortex-mcp";
import {
  ConnectorRegistry,
  ConnectorSourceStore,
  SourceFreshnessLedger,
  syncConnectorSource,
  type ConnectorDeltaEvent,
  type ConnectorPlugin,
  type ConnectorSyncCursor,
} from "@mocaos/cortex-connectors";
import {
  P77_REVISION_IDENTITY_SCHEMA,
  STRUCTURED_DOCUMENT_SCHEMA,
  compareDocumentRevisions,
  computeImmutableRevisionRecord,
  parseDocument,
  type StructuredDocument,
} from "@mocaos/cortex-parsers";

const NOW = 1_700_000_000_000;

const POLICY_V1 = [
  "# Refund Policy",
  "",
  "## Approvals",
  "",
  "| Item | Owner |",
  "| --- | --- |",
  "| Refund | Finance |",
  "| Credit | Treasury |",
  "",
  "Figure 1. Approval flow overview",
  "",
].join("\n");

const POLICY_V2 = [
  "# Refund Policy",
  "",
  "## Approvals",
  "",
  "| Item | Owner |",
  "| --- | --- |",
  "| Refund | Finance |",
  "| Credit | Controller |",
  "",
  "Figure 1. Approval flow overview",
  "",
].join("\n");

function activeForSource(
  engine: CortexEngine,
  scopeId: string,
  sourceUri: string,
): EvidenceRecord[] {
  return engine.listEvidenceBySource(scopeId, sourceUri, 500);
}

interface DemoDoc {
  externalId: string;
  title: string;
  sourceUri: string;
  content: string;
}

function scriptedDeltaPlugin(
  batches: ConnectorDeltaEvent[][],
): ConnectorPlugin<Record<string, unknown>> {
  let call = 0;
  return {
    id: "demo-p77-delta",
    label: "Demo P77 Delta",
    description: "Hermetic incremental delta connector for Wave 77 regression",
    configSchema: [{ key: "repo", label: "Repo", type: "text", required: true }],
    validateConfig(): void {},
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "ok" };
    },
    async *fetchDelta(
      _config: Record<string, unknown>,
      _secrets: Record<string, string>,
      _cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      const batch = batches[call] ?? [];
      call += 1;
      for (const event of batch) {
        if (signal.aborted) break;
        yield event;
      }
    },
  };
}

function demoPlugin(state: { docs: Map<string, DemoDoc> }): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "demo-p77",
    label: "Demo P77",
    description: "Hermetic connector for Wave 77 freshness reconciliation",
    configSchema: [{ key: "repo", label: "Repo", type: "text", required: true }],
    validateConfig(): void {},
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "ok" };
    },
    async *fetchDelta(
      _config: Record<string, unknown>,
      _secrets: Record<string, string>,
      _cursor: ConnectorSyncCursor,
      signal: AbortSignal,
    ): AsyncIterable<ConnectorDeltaEvent> {
      for (const doc of state.docs.values()) {
        if (signal.aborted) break;
        yield {
          kind: "upsert",
          doc: {
            externalId: doc.externalId,
            sourceUri: doc.sourceUri,
            title: doc.title,
            content: doc.content,
            contentHash: sha256Hex(doc.content),
            metadata: { kind: "demo", externalId: doc.externalId },
          },
        };
      }
    },
  };
}

describe("Wave 77 versioned documents & source freshness E2E", () => {
  test("parseDocument populates structured document, immutable revision identity and p77 exports", async () => {
    const bytes = new TextEncoder().encode(POLICY_V1);
    const parsed = await parseDocument(bytes, "policy-v1.md");
    const renamed = await parseDocument(bytes, "renamed-policy.md");

    expect(parsed.format).toBe("markdown");
    expect(parsed.title).toBe("Refund Policy");
    expect(parsed.metadata["structuredDocumentSchema"]).toBe(STRUCTURED_DOCUMENT_SCHEMA);
    const structured = parsed.metadata["structuredDocument"] as StructuredDocument;
    expect(structured.schema).toBe(STRUCTURED_DOCUMENT_SCHEMA);
    expect(structured.tables.length).toBeGreaterThan(0);
    expect(structured.tables[0]?.headers).toEqual(["Item", "Owner"]);
    expect(structured.tables[0]?.rows).toContainEqual(["Refund", "Finance"]);
    expect(structured.blocks.some((block) => block.kind === "heading")).toBe(true);
    expect(structured.blocks.some((block) => block.kind === "table")).toBe(true);

    expect(parsed.metadata["revision"]).toBe(parsed.sha256);
    expect(typeof parsed.metadata["revisionHash"]).toBe("string");
    expect(parsed.metadata["revisionHash"]).toMatch(/^[0-9a-f]{64}$/);

    const immutable = computeImmutableRevisionRecord({
      scopeId: "document",
      sourceId: "document",
      filename: "policy-v1.md",
      bytes,
    });
    expect(immutable.schema).toBe(P77_REVISION_IDENTITY_SCHEMA);
    expect(immutable.revisionHash).toBe(parsed.metadata["revisionHash"] as string);
    const renamedImmutable = computeImmutableRevisionRecord({
      scopeId: "document",
      sourceId: "document",
      filename: "renamed-policy.md",
      bytes,
    });
    expect(renamedImmutable.revisionHash).toBe(immutable.revisionHash);
    expect(compareDocumentRevisions(immutable, renamedImmutable).status).toBe(
      "same_content_renamed",
    );
    expect(renamed.metadata["revisionHash"]).toBe(parsed.metadata["revisionHash"]);
  });

  test("CortexEngine ingest -> recall -> locator preserves revision and citations reject stale/unrequested visual", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human = generateKeypair("human:p77-engine-e2e", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope(
        { id: "scope:p77-engine-e2e", name: "P77 Engine E2E", kind: "team" },
        human,
      );
      const sourceUri = "file:///docs/policy.md";
      const parsedV1 = await parseDocument(POLICY_V1, "policy.md");
      const batchV1 = await engine.recordEvidenceBatch(
        [
          {
            scopeId: scope.id,
            content: parsedV1.markdown,
            sourceUri,
            sourceClass: "local_document",
            metadata: {
              title: parsedV1.title,
              format: parsedV1.format,
              filename: "policy.md",
              sha256: parsedV1.sha256,
              revision: parsedV1.sha256,
              revisionHash: parsedV1.metadata["revisionHash"],
              structuredDocumentSchema: parsedV1.metadata["structuredDocumentSchema"],
              structuredDocument: parsedV1.metadata["structuredDocument"],
            },
          },
        ],
        human,
      );
      const recordV1 = batchV1.records[0] as EvidenceRecord;
      expect(recordV1).toBeDefined();
      expect(recordV1.metadata?.["revision"]).toBe(parsedV1.sha256);

      const recalled = await engine.recall({
        scopeId: scope.id,
        query: "Refund Finance approvals",
        k: 5,
      });
      expect(recalled.items.length).toBeGreaterThan(0);
      expect(recalled.items.some((item) => item.content.includes("Refund"))).toBe(true);

      const activeV1 = activeForSource(engine, scope.id, sourceUri);
      expect(activeV1).toHaveLength(1);
      const locatorV1 = extractEvidenceLocator({
        content: activeV1[0]!.content ?? "",
        sourceUri: activeV1[0]!.sourceUri,
        contentHash: activeV1[0]!.contentHash,
        metadata: activeV1[0]!.metadata,
      });
      expect(locatorV1.revision).toBe(parsedV1.sha256);
      expect(locatorV1.sourceUri).toBe(sourceUri);

      const freshCitation = buildVerifiedRevisionCitation({
        evidenceId: activeV1[0]!.id,
        scopeId: scope.id,
        sourceId: "policy.md",
        revisionHash: locatorV1.revision ?? "",
        activeRevisionHash: parsedV1.sha256,
        quote: "| Refund | Finance |",
        coordinates: { kind: locatorV1.kind, headingPath: locatorV1.headingPath },
      });
      expect(freshCitation.valid).toBe(true);
      expect(freshCitation.quote).toBe("| Refund | Finance |");

      // Replace with v2 and supersede the old revision: a citation pinned to
      // v1 is stale and must never leak its quote.
      const parsedV2 = await parseDocument(POLICY_V2, "policy.md");
      expect(parsedV2.sha256).not.toBe(parsedV1.sha256);
      const batchV2 = await engine.recordEvidenceBatch(
        [
          {
            scopeId: scope.id,
            content: parsedV2.markdown,
            sourceUri,
            sourceClass: "local_document",
            metadata: {
              title: parsedV2.title,
              format: parsedV2.format,
              filename: "policy.md",
              sha256: parsedV2.sha256,
              revision: parsedV2.sha256,
              revisionHash: parsedV2.metadata["revisionHash"],
              structuredDocumentSchema: parsedV2.metadata["structuredDocumentSchema"],
              structuredDocument: parsedV2.metadata["structuredDocument"],
            },
          },
        ],
        human,
      );
      expect(batchV2.records).toHaveLength(1);
      engine.supersedeEvidence(
        {
          scopeId: scope.id,
          evidenceId: recordV1.id,
          reason: "replaced by v2",
        },
        human,
      );
      const activeV2 = activeForSource(engine, scope.id, sourceUri);
      expect(activeV2).toHaveLength(1);
      expect(activeV2[0]!.metadata?.["revision"]).toBe(parsedV2.sha256);

      const staleCitation = buildVerifiedRevisionCitation({
        evidenceId: recordV1.id,
        scopeId: scope.id,
        sourceId: "policy.md",
        revisionHash: parsedV1.sha256,
        activeRevisionHash: parsedV2.sha256,
        quote: "| Refund | Finance |",
        coordinates: { kind: locatorV1.kind },
      });
      expect(staleCitation.valid).toBe(false);
      expect(staleCitation.staleCurrentDetected).toBe(true);
      expect(staleCitation.quote).toBeNull();
      expect(staleCitation.reasons).toContain("stale_revision");

      const unrequestedVisual = buildVerifiedRevisionCitation({
        evidenceId: activeV2[0]!.id,
        scopeId: scope.id,
        sourceId: "policy.md",
        revisionHash: parsedV2.sha256,
        activeRevisionHash: parsedV2.sha256,
        quote: "Refund",
        coordinates: { kind: locatorV1.kind },
        visualProcessingUsed: true,
        requestedVisualProcessing: false,
      });
      expect(unrequestedVisual.valid).toBe(false);
      expect(unrequestedVisual.unrequestedVisualBlocked).toBe(true);
      expect(unrequestedVisual.quote).toBeNull();
      expect(unrequestedVisual.reasons).toContain("unrequested_visual_processing");
    } finally {
      engine.close();
    }
  });

  test("syncConnectorSource preserves rename identity, blocks inferred deletion on truncated/partial sweeps, and withdraws on complete sweep with SourceFreshnessLedger", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human: PrincipalKeypair = generateKeypair("human:p77-connector-e2e", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope(
        { id: "scope:p77-connector-e2e", name: "P77 Connector E2E", kind: "team" },
        human,
      );
      const store = new ConnectorSourceStore(
        engine.db,
        Buffer.from("p77-connector-master-key"),
        () => NOW,
      );
      const registry = new ConnectorRegistry();
      const state = {
        docs: new Map<string, DemoDoc>([
          [
            "ext-a",
            {
              externalId: "ext-a",
              title: "Doc A",
              sourceUri: "demo://vault/a.md",
              content: "# Doc A\n\nAlpha body about refunds.",
            },
          ],
          [
            "ext-b",
            {
              externalId: "ext-b",
              title: "Doc B",
              sourceUri: "demo://vault/b.md",
              content: "# Doc B\n\nBeta body about invoices.",
            },
          ],
        ]),
      };
      registry.register(demoPlugin(state));
      const source = store.create({
        pluginId: "demo-p77",
        scopeId: scope.id,
        name: "Demo P77",
        config: { repo: "acme/docs" },
      });
      const ledger = new SourceFreshnessLedger({
        signer: human,
        defaultStaleAfterMs: 60_000,
      });

      const sync = (extra: { sweepStatus?: "complete" | "partial" | "aborted" | "auth_revoked" | "error"; truncated?: boolean } = {}) =>
        syncConnectorSource({
          engine,
          signer: human,
          store,
          registry,
          sourceId: source.id,
          freshnessLedger: ledger,
          ...extra,
        });

      const initial = await sync({ sweepStatus: "complete" });
      expect(initial.itemsUpserted).toBe(2);
      expect(initial.freshnessReceipt?.status).toBe("complete");
      expect(initial.freshnessTag).toBe("fresh");
      expect(ledger.evaluate(source.id)).toBe("fresh");
      expect(activeForSource(engine, scope.id, "demo://vault/a.md")).toHaveLength(1);
      expect(activeForSource(engine, scope.id, "demo://vault/b.md")).toHaveLength(1);
      const initialEpoch = ledger.latest(source.id)?.epoch ?? 0;

      // Verified rename: externalId stable, same content, new sourceUri.
      state.docs.set("ext-a", {
        ...state.docs.get("ext-a")!,
        sourceUri: "demo://archive/a.md",
      });
      const renamed = await sync({ sweepStatus: "complete" });
      expect(renamed.reconcilePlan?.completeSweep).toBe(true);
      expect(renamed.reconcilePlan?.inferredDeletionBlocked).toBe(false);
      expect(renamed.reconcilePlan?.counts.moved).toBe(1);
      expect(renamed.reconcilePlan?.counts.withdrawn).toBe(0);
      expect(renamed.itemsDeleted).toBe(0);
      expect(activeForSource(engine, scope.id, "demo://vault/a.md")).toHaveLength(0);
      expect(activeForSource(engine, scope.id, "demo://archive/a.md")).toHaveLength(1);
      expect(activeForSource(engine, scope.id, "demo://vault/b.md")).toHaveLength(1);
      const tombstonesAfterRename = Number(
        (engine.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get() as { n: number }).n,
      );
      expect(tombstonesAfterRename).toBe(0);
      expect(renamed.freshnessReceipt?.status).toBe("complete");
      expect(renamed.freshnessTag).toBe("fresh");

      // Upstream removes b, but the sweep was truncated: inferred deletion is
      // blocked and b's evidence + cursor itemHashes survive.
      state.docs.delete("ext-b");
      const truncated = await sync({ sweepStatus: "complete", truncated: true });
      expect(truncated.reconcilePlan?.completeSweep).toBe(false);
      expect(truncated.reconcilePlan?.inferredDeletionBlocked).toBe(true);
      expect(truncated.reconcilePlan?.counts.deferred).toBe(1);
      expect(truncated.reconcilePlan?.counts.withdrawn).toBe(0);
      expect(truncated.itemsDeleted).toBe(0);
      expect(activeForSource(engine, scope.id, "demo://vault/b.md")).toHaveLength(1);
      expect(Object.keys(store.getCursor(source.id).itemHashes).sort()).toEqual([
        "ext-a",
        "ext-b",
      ]);
      expect(truncated.freshnessReceipt?.status).toBe("partial");
      expect(truncated.freshnessTag).toBe("partial_sweep");
      expect(ledger.recallMetadata(source.id).freshnessTag).toBe("partial_sweep");

      // Explicit partial status also defers absence and preserves evidence.
      const partial = await sync({ sweepStatus: "partial" });
      expect(partial.reconcilePlan?.inferredDeletionBlocked).toBe(true);
      expect(partial.reconcilePlan?.counts.deferred).toBe(1);
      expect(partial.itemsDeleted).toBe(0);
      expect(activeForSource(engine, scope.id, "demo://vault/b.md")).toHaveLength(1);
      expect(partial.freshnessReceipt?.status).toBe("partial");
      expect(partial.freshnessTag).toBe("partial_sweep");

      // Complete untruncated sweep now withdraws the genuinely absent source
      // and advances the freshness receipt/epoch.
      const complete = await sync({ sweepStatus: "complete" });
      expect(complete.reconcilePlan?.completeSweep).toBe(true);
      expect(complete.reconcilePlan?.counts.withdrawn).toBe(1);
      expect(complete.itemsDeleted).toBe(1);
      expect(activeForSource(engine, scope.id, "demo://vault/b.md")).toHaveLength(0);
      expect(Object.keys(store.getCursor(source.id).itemHashes)).toEqual(["ext-a"]);
      expect(complete.freshnessReceipt?.status).toBe("complete");
      expect(complete.freshnessReceipt?.itemsRemoved).toBe(1);
      expect(complete.freshnessTag).toBe("fresh");
      expect(ledger.latest(source.id)?.epoch ?? 0).toBeGreaterThan(initialEpoch);
      expect(ledger.recallMetadata(source.id).freshnessTag).toBe("fresh");
      const recalledB = await engine.recall({
        scopeId: scope.id,
        query: "Beta invoices",
        k: 5,
      });
      expect(recalledB.items.some((item) => item.content.includes("Beta"))).toBe(false);
    } finally {
      engine.close();
    }
  });

  test("incremental delta-only sync with freshnessLedger keeps unchanged live documents active and records a fresh receipt", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human: PrincipalKeypair = generateKeypair("human:p77-delta-e2e", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope(
        { id: "scope:p77-delta-e2e", name: "P77 Delta E2E", kind: "team" },
        human,
      );
      const store = new ConnectorSourceStore(
        engine.db,
        Buffer.from("p77-delta-master-key"),
        () => NOW,
      );
      const upsertEvent = (
        externalId: string,
        sourceUri: string,
        title: string,
        content: string,
      ): ConnectorDeltaEvent => ({
        kind: "upsert",
        doc: {
          externalId,
          sourceUri,
          title,
          content,
          contentHash: sha256Hex(content),
          metadata: { kind: "demo", externalId },
        },
      });
      const uriA = "demo://delta/a.md";
      const uriB = "demo://delta/b.md";
      const batches: ConnectorDeltaEvent[][] = [
        [
          upsertEvent("ext-a", uriA, "Doc A", "# Doc A\n\nAlpha body about refunds."),
          upsertEvent("ext-b", uriB, "Doc B", "# Doc B\n\nBeta body about invoices."),
        ],
        // Delta-only pass: only changed ext-a is emitted; ext-b is unmentioned.
        [upsertEvent("ext-a", uriA, "Doc A", "# Doc A\n\nAlpha body about refunds and credits.")],
        // Explicit delete on a truncated delta pass must be deferred too.
        [{ kind: "delete", externalId: "ext-b", sourceUri: uriB }],
        // On an untruncated delta pass, an explicit delete applies normally.
        [{ kind: "delete", externalId: "ext-b", sourceUri: uriB }],
      ];
      const registry = new ConnectorRegistry();
      registry.register(scriptedDeltaPlugin(batches));
      const source = store.create({
        pluginId: "demo-p77-delta",
        scopeId: scope.id,
        name: "Demo P77 Delta",
        config: { repo: "acme/docs" },
      });
      const ledger = new SourceFreshnessLedger({
        signer: human,
        defaultStaleAfterMs: 60_000,
      });
      const sync = (extra: { truncated?: boolean } = {}) =>
        syncConnectorSource({
          engine,
          signer: human,
          store,
          registry,
          sourceId: source.id,
          freshnessLedger: ledger,
          ...extra,
        });

      const initial = await sync({});
      expect(initial.itemsUpserted).toBe(2);
      expect(activeForSource(engine, scope.id, uriA)).toHaveLength(1);
      expect(activeForSource(engine, scope.id, uriB)).toHaveLength(1);

      const delta = await sync();
      expect(delta.reconcilePlan?.counts.withdrawn).toBe(0);
      expect(delta.reconcilePlan?.counts.deferred).toBe(0);
      expect(delta.itemsDeleted).toBe(0);
      expect(delta.itemsUpserted).toBe(1);
      expect(activeForSource(engine, scope.id, uriA)).toHaveLength(1);
      expect(activeForSource(engine, scope.id, uriB)).toHaveLength(1);
      const activeEvidenceB = Number(
        (
          engine.db
            .prepare(
              "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND source_uri = ? AND status = 'active'",
            )
            .get(scope.id, uriB) as { n: number }
        ).n,
      );
      expect(activeEvidenceB).toBe(1);
      const tombstones = (): number =>
        Number((engine.db.prepare("SELECT COUNT(*) AS n FROM tombstones").get() as { n: number }).n);
      expect(tombstones()).toBe(0);
      expect(delta.freshnessReceipt?.status).toBe("complete");
      expect(delta.freshnessReceipt?.itemsRemoved).toBe(0);
      expect(delta.freshnessReceipt?.itemsUpdated).toBe(1);
      expect(delta.freshnessReceipt?.itemsSeen).toBeGreaterThan(0);
      expect(delta.freshnessTag).toBe("fresh");
      expect(ledger.evaluate(source.id)).toBe("fresh");
      expect(Object.keys(store.getCursor(source.id).itemHashes).sort()).toEqual([
        "ext-a",
        "ext-b",
      ]);

      const truncatedDelete = await sync({ truncated: true });
      expect(truncatedDelete.reconcilePlan?.completeSweep).toBe(false);
      expect(truncatedDelete.reconcilePlan?.inferredDeletionBlocked).toBe(true);
      expect(truncatedDelete.reconcilePlan?.counts.withdrawn).toBe(0);
      expect(truncatedDelete.itemsDeleted).toBe(0);
      expect(activeForSource(engine, scope.id, uriA)).toHaveLength(1);
      expect(activeForSource(engine, scope.id, uriB)).toHaveLength(1);
      expect(tombstones()).toBe(0);
      expect(truncatedDelete.freshnessReceipt?.status).toBe("partial");
      expect(truncatedDelete.freshnessTag).toBe("partial_sweep");

      const explicitDelete = await sync();
      expect(explicitDelete.reconcilePlan?.counts.withdrawn).toBe(1);
      expect(explicitDelete.itemsDeleted).toBe(1);
      expect(activeForSource(engine, scope.id, uriA)).toHaveLength(1);
      expect(activeForSource(engine, scope.id, uriB)).toHaveLength(0);
      expect(explicitDelete.freshnessReceipt?.status).toBe("complete");
      expect(explicitDelete.freshnessReceipt?.itemsRemoved).toBe(1);
      expect(explicitDelete.freshnessTag).toBe("fresh");
      expect(Object.keys(store.getCursor(source.id).itemHashes)).toEqual(["ext-a"]);
    } finally {
      engine.close();
    }
  });

  test("live cortex_recall evidence locator with revision metadata validates against cortex_recall outputSchema", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human: PrincipalKeypair = generateKeypair("human:p77-mcp-schema", "human");
    engine.registerPrincipal(human);
    try {
      const scope = engine.createScope(
        { id: "scope:p77-mcp-schema", name: "P77 MCP Schema", kind: "team" },
        human,
      );
      const revision = "a".repeat(64);
      const revisionHash = "b".repeat(64);
      await engine.recordEvidenceBatch(
        [
          {
            scopeId: scope.id,
            content: "# Refund Policy\n\nRefund approvals and credits body.",
            sourceUri: "file:///docs/refund-policy.md",
            sourceClass: "human_document",
            metadata: {
              title: "Refund Policy",
              format: "markdown",
              revision,
              revisionHash,
              revisionStatus: "verified_same_revision",
            },
          },
        ],
        human,
      );
      const outcome = await runTool(
        "cortex_recall",
        { query: "Refund approvals credits", scope_id: scope.id, k: 5 },
        { engine, signer: human, defaultScopeId: scope.id },
      );
      const items = outcome.structuredContent["items"] as Array<Record<string, unknown>>;
      expect(items.length).toBeGreaterThan(0);
      const locator = items[0]?.["locator"] as Record<string, unknown> | undefined;
      expect(locator?.["revision"]).toBe(revision);
      expect(locator?.["revisionStatus"]).toBe("verified_same_revision");

      const recallTool = TOOL_DEFINITIONS.find((tool) => tool.name === "cortex_recall");
      expect(recallTool).toBeDefined();
      const schema = pruneToolSchemaDefs(recallTool!.outputSchema);
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(ajv);
      const validate = ajv.compile(schema as Record<string, unknown>);
      const valid = validate(outcome.structuredContent);
      expect(valid, JSON.stringify(validate.errors)).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("propagateSourceWithdrawalAtCommit invalidates revoked-only sections, retains independent support, and reads write zero SQLite rows", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    const human = generateKeypair("human:p77-cascade-e2e", "human");
    engine.registerPrincipal(human);
    const totalChanges = (): number => {
      const row = engine.db
        .prepare("SELECT total_changes() AS n")
        .get<{ n: number }>();
      return Number(row?.n ?? 0);
    };
    try {
      const scope = engine.createScope(
        { id: "scope:p77-cascade-e2e", name: "P77 Cascade E2E", kind: "team" },
        human,
      );
      const parsed = await parseDocument(POLICY_V1, "policy.md");
      await engine.recordEvidenceBatch(
        [
          {
            scopeId: scope.id,
            content: parsed.markdown,
            sourceUri: "file:///docs/policy.md",
            sourceClass: "local_document",
            metadata: {
              title: parsed.title,
              revision: parsed.sha256,
              revisionHash: parsed.metadata["revisionHash"],
              structuredDocument: parsed.metadata["structuredDocument"],
            },
          },
        ],
        human,
      );

      const cascade = propagateSourceWithdrawalAtCommit({
        revokedSourceIds: ["src-revoked"],
        revokedRevisionHashes: [],
        sections: [
          {
            sectionId: "sec-revoked-only",
            scopeId: scope.id,
            supportGroups: [[{ sourceId: "src-revoked", revisionHash: "rev-1" }]],
          },
          {
            sectionId: "sec-independent",
            scopeId: scope.id,
            supportGroups: [
              [{ sourceId: "src-revoked", revisionHash: "rev-1" }],
              [{ sourceId: "src-live", revisionHash: "rev-live" }],
            ],
          },
        ],
        cacheKeysBySource: { "src-revoked": ["cache-b", "cache-a"] },
        attemptedRetrySourceIds: ["src-revoked"],
      });
      expect(cascade.invalidatedSectionIds).toEqual(["sec-revoked-only"]);
      expect(cascade.retainedSectionIds).toEqual(["sec-independent"]);
      expect(cascade.invalidatedCacheKeys).toEqual(["cache-a", "cache-b"]);
      expect(cascade.revokedRetryBlocked).toBe(true);

      // Zero writes across every read surface (recall, locator extraction,
      // citation check, withdrawal cascade, freshness metadata).
      const ledger = new SourceFreshnessLedger({ signer: human });
      ledger.recordSync({
        sourceId: "source-fresh",
        scopeId: scope.id,
        cursor: "c1",
        itemsSeen: 1,
        itemsUpdated: 1,
        itemsRemoved: 0,
        status: "complete",
      });
      const beforeReads = totalChanges();
      const recalled = await engine.recall({
        scopeId: scope.id,
        query: "Refund Finance",
        k: 5,
      });
      expect(recalled.items.length).toBeGreaterThan(0);
      const records = activeForSource(engine, scope.id, "file:///docs/policy.md");
      expect(records).toHaveLength(1);
      const locator = extractEvidenceLocator({
        content: records[0]!.content ?? "",
        sourceUri: records[0]!.sourceUri,
        contentHash: records[0]!.contentHash,
        metadata: records[0]!.metadata,
      });
      expect(locator.revision).toBe(parsed.sha256);
      const citation = buildVerifiedRevisionCitation({
        evidenceId: records[0]!.id,
        scopeId: scope.id,
        sourceId: "policy.md",
        revisionHash: locator.revision ?? "",
        activeRevisionHash: parsed.sha256,
        quote: "Refund",
        coordinates: { kind: locator.kind },
      });
      expect(citation.valid).toBe(true);
      propagateSourceWithdrawalAtCommit({
        revokedSourceIds: ["src-revoked"],
        sections: [
          {
            sectionId: "sec-check",
            scopeId: scope.id,
            supportGroups: [[{ sourceId: "src-revoked", revisionHash: "rev-1" }]],
          },
        ],
      });
      expect(ledger.recallMetadata("source-fresh").freshnessTag).toBe("fresh");
      const afterReads = totalChanges();
      expect(afterReads - beforeReads).toBe(0);

      // Positive write control proves total_changes() moves on this connection.
      await engine.recordEvidence(
        { scopeId: scope.id, content: "Positive write control sentence." },
        human,
      );
      expect(totalChanges() - afterReads).toBeGreaterThan(0);
    } finally {
      engine.close();
    }
  });
});
