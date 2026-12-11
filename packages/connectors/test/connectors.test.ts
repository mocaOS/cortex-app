/**
 * Connector plugin engine: registry, encrypted store, sync semantics.
 *
 * These tests use a real `CortexEngine` on `:memory:` for the same reason the
 * git feeder tests do — retraction, tombstones and recall are engine behaviour,
 * so the only honest way to prove "0 stale hits" is through the engine that
 * owns them.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  abortConnectorSync,
  chunkConnectorContent,
  connectorBackoffMinutes,
  createDefaultConnectorRegistry,
  decryptConnectorSecrets,
  encryptConnectorSecrets,
  isConnectorSyncActive,
  scrubConnectorSecrets,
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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface DemoDoc {
  title: string;
  content: string;
  validAt?: number;
}

interface DemoState {
  docs: Map<string, DemoDoc>;
  deletes: string[];
  failWith?: string;
  /** Pause the generator once `emitted` documents have been yielded. */
  pauseAfter?: number;
  pause?: (signal: AbortSignal) => Promise<void>;
  onPause?: () => void;
}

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
      let emitted = 0;
      for (const [externalId, doc] of state.docs) {
        if (state.pause !== undefined && state.pauseAfter === emitted) {
          state.onPause?.();
          await state.pause(signal);
        }
        if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
        if (state.failWith !== undefined) throw new Error(state.failWith);
        const event: ConnectorDeltaEvent = {
          kind: "upsert",
          doc: {
            externalId,
            sourceUri: `demo://acme/${externalId}`,
            title: doc.title,
            content: doc.content,
            contentHash: sha256Hex(doc.content),
            ...(doc.validAt !== undefined ? { validAt: doc.validAt } : {}),
            metadata: { kind: "demo", externalId },
          },
        };
        emitted += 1;
        yield event;
      }
      if (state.pause !== undefined && state.pauseAfter === emitted) {
        state.onPause?.();
        await state.pause(signal);
      }
      if (signal.aborted) throw new CortexError("aborted", "Sync aborted");
      if (state.failWith !== undefined) throw new Error(state.failWith);
      for (const externalId of state.deletes) {
        yield { kind: "delete", externalId, sourceUri: `demo://acme/${externalId}` };
      }
    },
  };
}

function setup(): {
  engine: CortexEngine;
  human: ReturnType<typeof generateKeypair>;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  advance: (ms: number) => void;
} {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:connectors", "human");
  engine.registerPrincipal(human);
  let now = 1_700_000_000_000;
  const store = new ConnectorSourceStore(engine.db, Buffer.from("test-master-key"), () => now);
  const registry = new ConnectorRegistry();
  return {
    engine,
    human,
    store,
    registry,
    scopeId: DEFAULT_PRIVATE_SCOPE_ID,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function activeForSource(engine: CortexEngine, scopeId: string, sourceUri: string) {
  return engine.listEvidenceBySource(scopeId, sourceUri, 500);
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

describe("ConnectorRegistry", () => {
  test("register / get / has / list / unregister", () => {
    const { registry } = setup();
    const plugin = createDemoPlugin({ docs: new Map(), deletes: [] });
    expect(registry.register(plugin)).toBe(registry);
    expect(registry.has("demo")).toBe(true);
    expect(registry.get("demo")?.label).toBe("Demo");
    expect(registry.list()).toEqual([
      {
        id: "demo",
        label: "Demo",
        description: "Hermetic demo connector",
        configSchema: plugin.configSchema,
      },
    ]);
    expect(registry.unregister("demo")).toBe(true);
    expect(registry.unregister("demo")).toBe(false);
    expect(registry.has("demo")).toBe(false);
  });

  test("rejects malformed plugins", () => {
    const { registry } = setup();
    expect(() => registry.register({ id: "broken" } as unknown as ConnectorPlugin<never>)).toThrow(
      /label is required/,
    );
  });

  test("default registry ships Paperless-ngx with a form schema", () => {
    const registry = createDefaultConnectorRegistry();
    expect(registry.has("paperless-ngx")).toBe(true);
    const descriptor = registry.list().find((entry) => entry.id === "paperless-ngx");
    expect(descriptor?.id).toBe("paperless-ngx");
    const keys = (descriptor?.configSchema ?? []).map((field) => field.key);
    expect(keys).toContain("baseUrl");
    expect(keys).toContain("token");
    expect(keys).toContain("tagIds");
    const tokenField = descriptor?.configSchema.find((field) => field.key === "token");
    expect(tokenField?.type).toBe("secret");
  });

  test("loadDynamic imports a plugin module once on demand", async () => {
    const { registry } = setup();
    const dir = tempDir("cortex-connector-plugin-");
    const file = join(dir, "plugin.ts");
    writeFileSync(
      file,
      `export default {
  id: "dyn",
  label: "Dynamic",
  description: "Loaded from disk",
  configSchema: [],
  validateConfig() {},
  async verify() { return { ok: true, message: "ok" }; },
  async *fetchDelta() {}
};\n`,
    );
    const plugin = await registry.loadDynamic(file);
    expect(plugin.id).toBe("dyn");
    expect(registry.has("dyn")).toBe(true);
    await expect(registry.loadDynamic(join(dir, "missing.ts"))).rejects.toThrow(/could not be loaded/);
  });
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

describe("ConnectorSourceStore", () => {
  test("encrypts secrets with AES-256-GCM and never returns them", () => {
    const { engine, store, scopeId } = setup();
    const record = store.create({
      pluginId: "demo",
      scopeId,
      name: "Demo docs",
      config: { repo: "acme/docs" },
      secrets: { token: "super-secret-token" },
      autoSyncMinutes: 30,
    });
    expect(record.hasSecrets).toBe(true);
    expect(record.secretKeys).toEqual(["token"]);
    expect(record.lastStatus).toBe("idle");
    expect(JSON.stringify(record)).not.toContain("super-secret-token");

    const row = engine.db
      .prepare("SELECT * FROM connector_sources WHERE id = ?")
      .get<Record<string, unknown>>(record.id) as Record<string, unknown>;
    expect(row.secrets_ciphertext).not.toBe("super-secret-token");
    expect(JSON.stringify(row)).not.toContain("super-secret-token");

    expect(store.decryptSecretsFor(record.id)).toEqual({ token: "super-secret-token" });

    // Ciphertext round-trips through the exported primitives too.
    const encrypted = encryptConnectorSecrets({ token: "abc" }, Buffer.from("k"));
    expect(decryptConnectorSecrets(encrypted.ciphertext, encrypted.iv, encrypted.tag, Buffer.from("k"))).toEqual({
      token: "abc",
    });

    const updated = store.update(record.id, { secrets: null });
    expect(updated?.hasSecrets).toBe(false);
    expect(updated?.secretKeys).toEqual([]);
    expect(store.decryptSecretsFor(record.id)).toEqual({});
  });

  test("list filters by scope and plugin; delete removes the row", () => {
    const { store, scopeId, engine } = setup();
    engine.registerPrincipal(generateKeypair("human:other", "human"));
    const first = store.create({ pluginId: "demo", scopeId, name: "A", config: { repo: "a" } });
    const second = store.create({ pluginId: "other", scopeId, name: "B", config: {} });
    const third = store.create({ pluginId: "demo", scopeId: "scope:other", name: "C", config: {} });
    expect(store.list({ scopeId }).map((row) => row.id).sort()).toEqual([first.id, second.id].sort());
    expect(store.list({ pluginId: "demo" }).map((row) => row.id).sort()).toEqual(
      [first.id, third.id].sort(),
    );
    expect(store.delete(first.id)).toBe(true);
    expect(store.delete(first.id)).toBe(false);
    expect(store.get(first.id)).toBeUndefined();
  });

  test("cursor persistence round-trips without losing unknown entries", () => {
    const { store, scopeId } = setup();
    const source = store.create({ pluginId: "demo", scopeId, name: "A", config: {} });
    expect(store.getCursor(source.id)).toEqual({ itemHashes: {} });
    store.saveCursor(source.id, { cursor: "2024-01-01T00:00:00Z", itemHashes: { "1": "h1" } });
    expect(store.getCursor(source.id)).toEqual({
      cursor: "2024-01-01T00:00:00Z",
      itemHashes: { "1": "h1" },
    });
  });

  test("failure backoff grows exponentially and caps at 24h; success resets", () => {
    const { store, scopeId, advance } = setup();
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "scheduled",
      config: {},
      autoSyncMinutes: 60,
    });
    expect(connectorBackoffMinutes(60, 1)).toBe(60);
    expect(connectorBackoffMinutes(60, 2)).toBe(120);
    expect(connectorBackoffMinutes(60, 5)).toBe(960);
    expect(connectorBackoffMinutes(60, 6)).toBe(1440);
    expect(connectorBackoffMinutes(60, 20)).toBe(1440);

    advance(10_000);
    store.recordFailure(source.id, "first failure");
    let row = store.get(source.id);
    expect(row?.lastStatus).toBe("error");
    expect(row?.consecutiveFailures).toBe(1);
    expect(row?.nextSyncDue).toBe(1_700_000_000_000 + 10_000 + 60 * 60_000);

    advance(1_000);
    store.recordFailure(source.id, "second failure");
    row = store.get(source.id);
    expect(row?.consecutiveFailures).toBe(2);
    expect(row?.nextSyncDue).toBe(1_700_000_000_000 + 11_000 + 120 * 60_000);

    advance(3_600_000);
    store.recordSuccess(source.id);
    row = store.get(source.id);
    expect(row?.lastStatus).toBe("ok");
    expect(row?.consecutiveFailures).toBe(0);
    expect(row?.lastError).toBeUndefined();
    expect(row?.nextSyncDue).toBe(1_700_000_000_000 + 3_611_000 + 60 * 60_000);

    const manual = store.create({ pluginId: "demo", scopeId, name: "manual", config: {} });
    store.recordFailure(manual.id, "boom");
    expect(store.get(manual.id)?.nextSyncDue).toBeUndefined();
    store.recordSuccess(manual.id);
    expect(store.get(manual.id)?.nextSyncDue).toBeUndefined();
  });

  test("stored errors are scrubbed of every secret value", () => {
    const { store, scopeId, engine } = setup();
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "secretive",
      config: {},
      secrets: { token: "tok-live-123456", password: "hunter2" },
    });
    store.markStatus(source.id, "error", {
      error: "upstream said token tok-live-123456 and password hunter2 are wrong",
    });
    const stored = store.get(source.id)?.lastError ?? "";
    expect(stored).not.toContain("tok-live-123456");
    expect(stored).not.toContain("hunter2");
    expect(stored).toContain("***");
    const row = engine.db
      .prepare("SELECT last_error FROM connector_sources WHERE id = ?")
      .get<{ last_error: string }>(source.id) as { last_error: string };
    expect(row.last_error).not.toContain("hunter2");
    expect(scrubConnectorSecrets("Token abcdefgh12345678 rejected", {})).toBe("Token *** rejected");
  });

  test("credential-shaped config keys are rejected before they can be stored", () => {
    const { store, scopeId } = setup();
    expect(() =>
      store.create({
        pluginId: "demo",
        scopeId,
        name: "Leaky",
        config: { repo: "acme/docs", token: "plaintext-token" },
      }),
    ).toThrow(/token must be supplied in secrets, not config/);
    expect(() =>
      store.create({
        pluginId: "demo",
        scopeId,
        name: "Leaky",
        config: { repo: "acme/docs", password: "hunter2" },
      }),
    ).toThrow(/password must be supplied in secrets, not config/);

    const source = store.create({ pluginId: "demo", scopeId, name: "Clean", config: { repo: "x" } });
    expect(() => store.update(source.id, { config: { repo: "x", apiKey: "abc" } })).toThrow(
      /apiKey must be supplied in secrets, not config/,
    );
    // An untouched (empty) form field is tolerated.
    const empty = store.create({
      pluginId: "demo",
      scopeId,
      name: "Empty",
      config: { repo: "x", token: "" },
    });
    expect(empty.config).toEqual({ repo: "x", token: "" });
    expect(JSON.stringify(store.list({ scopeId }))).not.toContain("plaintext-token");
  });

  test("timestamps stay honest: failures and aborts never advance lastSyncedAt", () => {
    const { store, scopeId } = setup();
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "honest",
      config: {},
      autoSyncMinutes: 60,
    });
    store.markStatus(source.id, "error", { error: "boom" });
    expect(store.get(source.id)?.lastError).toBe("boom");

    // Entering syncing clears the previous error (a fresh attempt).
    store.markStatus(source.id, "syncing");
    expect(store.get(source.id)?.lastStatus).toBe("syncing");
    expect(store.get(source.id)?.lastError).toBeUndefined();

    store.recordFailure(source.id, "still failing");
    expect(store.get(source.id)?.lastStatus).toBe("error");
    expect(store.get(source.id)?.lastSyncedAt).toBeUndefined();
    expect(store.get(source.id)?.nextSyncDue).toBeDefined();

    store.recordSuccess(source.id);
    expect(store.get(source.id)?.lastStatus).toBe("ok");
    expect(store.get(source.id)?.lastSyncedAt).toBeDefined();
    expect(store.get(source.id)?.lastError).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

describe("syncConnectorSource", () => {
  test("initial sync writes signed evidence, advances the cursor and marks success", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([
        ["1", { title: "Invoice", content: "# Invoice\n\nAcme invoice total 42 EUR.", validAt: 1_600_000_000_000 }],
      ]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "Demo",
      config: { repo: "acme/invoices" },
      secrets: { token: "demo-token" },
      autoSyncMinutes: 30,
    });

    const result = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(result.itemsUpserted).toBe(1);
    expect(result.itemsSkipped).toBe(0);
    expect(result.itemsDeleted).toBe(0);
    expect(result.evidenceCount).toBeGreaterThan(0);
    expect(result.pluginId).toBe("demo");

    const records = activeForSource(engine, scopeId, "demo://acme/1");
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]?.content).toContain("Acme invoice total 42 EUR.");
    expect(records[0]?.sourceClass).toBe("demo");
    expect(records[0]?.validAt).toBe(1_600_000_000_000);
    const meta = records[0]?.metadata as Record<string, unknown>;
    expect(meta.connectorId).toBe(source.id);
    expect(meta.pluginId).toBe("demo");
    expect(meta.externalId).toBe("1");
    expect(meta.title).toBe("Invoice");
    expect(typeof meta.contentHash).toBe("string");

    const after = store.get(source.id);
    expect(after?.lastStatus).toBe("ok");
    expect(after?.documentCount).toBe(1);
    expect(after?.consecutiveFailures).toBe(0);
    expect(after?.nextSyncDue).toBeGreaterThan(Date.now());
    expect(store.getCursor(source.id).itemHashes).toEqual({ "1": sha256Hex(state.docs.get("1")!.content) });
  });

  test("unchanged documents are skipped before any write", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([["1", { title: "Note", content: "# Note\n\nStable connector content." }]]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });

    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    const before = activeForSource(engine, scopeId, "demo://acme/1").length;
    const second = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(second.itemsSkipped).toBe(1);
    expect(second.itemsUpserted).toBe(0);
    expect(second.evidenceCount).toBe(0);
    expect(activeForSource(engine, scopeId, "demo://acme/1").length).toBe(before);
  });

  test("a modified document retracts its previous chunks", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([["1", { title: "Doc", content: "# Doc\n\nold marker alpha value." }]]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });
    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(activeForSource(engine, scopeId, "demo://acme/1").some((row) => row.content?.includes("old marker"))).toBe(true);

    state.docs.set("1", { title: "Doc", content: "# Doc\n\nnew marker beta value." });
    const result = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(result.itemsUpserted).toBe(1);
    const records = activeForSource(engine, scopeId, "demo://acme/1");
    expect(records.some((row) => row.content?.includes("old marker"))).toBe(false);
    expect(records.some((row) => row.content?.includes("new marker"))).toBe(true);
    expect(records.some((row) => row.status === "retracted")).toBe(false);
  });

  test("deleted documents cascade via forgetBySourcePrefix and leave zero recall hits", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([["1", { title: "Doc", content: "# Doc\n\nzebrafish connector marker." }]]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });
    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    const recalledBefore = await engine.recall({ scopeId, query: "zebrafish connector marker", k: 5 });
    expect(recalledBefore.items.some((item) => item.content.includes("zebrafish"))).toBe(true);

    state.docs.delete("1");
    state.deletes = ["1"];
    const result = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(result.itemsDeleted).toBe(1);
    expect(activeForSource(engine, scopeId, "demo://acme/1")).toHaveLength(0);
    const recalledAfter = await engine.recall({ scopeId, query: "zebrafish connector marker", k: 5 });
    expect(recalledAfter.items.some((item) => item.content.includes("zebrafish"))).toBe(false);
    expect(store.getCursor(source.id).itemHashes).toEqual({});
  });

  test("fenced code blocks are atomic and `#` inside a fence is body text, not a heading", () => {
    const codeLines = Array.from(
      { length: 70 },
      (_value, index) => `const value${index} = "# comment ${index}";`,
    );
    const markdown = [
      "# Guide",
      "",
      "Intro paragraph.",
      "",
      "```ts",
      "# not a heading",
      ...codeLines,
      "",
      "const afterBlank = true;",
      "```",
      "",
      "## Next",
      "",
      "After the fence.",
    ].join("\n");

    const chunks = chunkConnectorContent(markdown, 1800);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.headingPath).not.toContain("not a heading");
    }
    const fenceChunk = chunks.find((chunk) => chunk.content.includes("# not a heading"));
    expect(fenceChunk).toBeDefined();
    // The whole fence stays in one chunk, including blank lines and the close.
    expect(fenceChunk?.content.includes("```ts")).toBe(true);
    expect(fenceChunk?.content.includes("const afterBlank = true;")).toBe(true);
    expect(fenceChunk?.content.trimEnd().endsWith("```")).toBe(true);
    expect((fenceChunk?.content ?? "").length).toBeGreaterThan(1800);
    expect(fenceChunk?.headingPath).toEqual(["Guide"]);
    const tail = chunks.find((chunk) => chunk.content.includes("After the fence."));
    expect(tail?.headingPath).toEqual(["Guide", "Next"]);
  });

  test("keeps sibling H2 changelog weeks flat instead of nesting them", () => {
    // A changelog that opens at `##` (no H1): a bare-title stack sliced by
    // `level - 1` leaves last week's H2 at index 0, so the second week nests
    // under the first. The stack must be popped by level instead.
    const markdown = [
      "## Week of 7 December 2026",
      "",
      "### Improved",
      "",
      "First week improvement paragraph.",
      "",
      "## Week of 30 November 2026",
      "",
      "### Improved",
      "",
      "Second week improvement paragraph.",
    ].join("\n");
    const chunks = chunkConnectorContent(markdown, 1800);
    const first = chunks.find((chunk) =>
      chunk.content.includes("First week improvement paragraph."),
    );
    const second = chunks.find((chunk) =>
      chunk.content.includes("Second week improvement paragraph."),
    );
    expect(first?.headingPath).toEqual(["Week of 7 December 2026", "Improved"]);
    expect(second?.headingPath).toEqual(["Week of 30 November 2026", "Improved"]);
    expect(second?.headingPath).not.toContain("Week of 7 December 2026");
    expect(second?.context.startsWith("Week of 30 November 2026 > Improved\n\n")).toBe(true);
  });

  test("pops skipped heading levels by level, not by index", () => {
    const markdown = [
      "# Top",
      "",
      "Top body paragraph.",
      "",
      "### Sub A",
      "",
      "Sub A body paragraph.",
      "",
      "### Sub B",
      "",
      "Sub B body paragraph.",
      "",
      "## Sibling",
      "",
      "Sibling body paragraph.",
    ].join("\n");
    const chunks = chunkConnectorContent(markdown, 1800);
    const headingPathFor = (needle: string): string[] | undefined =>
      chunks.find((chunk) => chunk.content.includes(needle))?.headingPath;
    // `#` → `###` skips a level; the breadcrumb records the real ancestors.
    expect(headingPathFor("Sub A body paragraph.")).toEqual(["Top", "Sub A"]);
    // A sibling `###` pops the previous `###` but keeps `# Top`.
    expect(headingPathFor("Sub B body paragraph.")).toEqual(["Top", "Sub B"]);
    // `##` pops both `###` frames back to its own level.
    expect(headingPathFor("Sibling body paragraph.")).toEqual(["Top", "Sibling"]);
    expect(headingPathFor("Sibling body paragraph.")).not.toContain("Sub B");
  });

  test("large documents are chunked on structure, preserving heading breadcrumbs", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const paragraph = "Connector paragraph about invoices and embeddings. ".repeat(30).trim();
    const content = `# Handbook\n\n## Invoices\n\n${paragraph}\n\n${paragraph}\n\n## Archive\n\n${paragraph}`;
    expect(content.length).toBeGreaterThan(1800);
    const state: DemoState = { docs: new Map([["1", { title: "Handbook", content }]]), deletes: [] };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });
    const result = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(result.evidenceCount).toBeGreaterThan(1);
    const records = activeForSource(engine, scopeId, "demo://acme/1");
    expect(records.length).toBe(result.evidenceCount);
    // Every chunk keeps its heading breadcrumb and stays within the bound.
    for (const record of records) {
      expect(record.content?.startsWith("Handbook")).toBe(true);
      expect((record.content ?? "").length).toBeLessThanOrEqual(1800 + 64);
    }
    const chunks = chunkConnectorContent(content);
    expect(chunks.length).toBeGreaterThan(1);
  });

  test("abort mid-sync unlocks immediately, marks Sync aborted and does not advance the cursor", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    let abortAware: ((signal: AbortSignal) => Promise<void>) | undefined;
    let paused = false;
    const state: DemoState = {
      docs: new Map([
        ["1", { title: "One", content: "# One\n\nfirst connector document." }],
        ["2", { title: "Two", content: "# Two\n\nsecond connector document." }],
      ]),
      deletes: [],
      pauseAfter: 1,
      onPause: () => {
        paused = true;
      },
    };
    abortAware = (signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    state.pause = (signal) => (abortAware as (signal: AbortSignal) => Promise<void>)(signal);
    registry.register(createDemoPlugin(state));
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "Demo",
      config: { repo: "x" },
      autoSyncMinutes: 15,
    });

    const running = syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    await waitFor(() => paused);
    expect(isConnectorSyncActive(source.id)).toBe(true);
    expect(abortConnectorSync(source.id, store)).toBe(true);
    expect(isConnectorSyncActive(source.id)).toBe(false);

    let error: unknown;
    try {
      await running;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("aborted");

    const after = store.get(source.id);
    expect(after?.lastStatus).toBe("error");
    expect(after?.lastError).toBe("Sync aborted");
    // An aborted attempt is not a sync.
    expect(after?.lastSyncedAt).toBeUndefined();
    // Aborted runs never persist a half-advanced cursor.
    expect(store.getCursor(source.id).itemHashes).toEqual({});
    expect(abortConnectorSync(source.id, store)).toBe(false);

    // An immediate retry is allowed and completes.
    state.pause = undefined;
    state.pauseAfter = undefined;
    const retry = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(retry.itemsUpserted).toBe(2);
    expect(store.get(source.id)?.lastStatus).toBe("ok");
  });

  test("upstream failures are recorded with secrets scrubbed and a backoff scheduled", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([["1", { title: "One", content: "# One\n\nbody" }]]),
      deletes: [],
      failWith: "upstream rejected token tok-live-abcdef",
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({
      pluginId: "demo",
      scopeId,
      name: "Demo",
      config: { repo: "x" },
      secrets: { token: "tok-live-abcdef" },
      autoSyncMinutes: 60,
    });

    let error: unknown;
    try {
      await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CortexError);
    expect((error as Error).message).not.toContain("tok-live-abcdef");
    const after = store.get(source.id);
    expect(after?.lastStatus).toBe("error");
    expect(after?.consecutiveFailures).toBe(1);
    expect(after?.lastError).not.toContain("tok-live-abcdef");
    expect(after?.lastError).toContain("***");
    expect(after?.nextSyncDue).toBe(1_700_000_000_000 + 60 * 60_000);
    expect(isConnectorSyncActive(source.id)).toBe(false);
  });

  test("a second concurrent sync rejects with a conflict and the lock is released", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    let release: (() => void) | undefined;
    let paused = false;
    const state: DemoState = {
      docs: new Map([["1", { title: "One", content: "# One\n\ndoc" }]]),
      deletes: [],
      pauseAfter: 0,
      onPause: () => {
        paused = true;
      },
      pause: () => new Promise<void>((resolve) => (release = resolve)),
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });

    const first = syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    await waitFor(() => paused);

    let conflict: unknown;
    try {
      await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    } catch (caught) {
      conflict = caught;
    }
    expect(conflict).toBeInstanceOf(CortexError);
    expect((conflict as CortexError).code).toBe("conflict");
    expect((conflict as Error).message).toContain("connector sync already running");

    (release as () => void)();
    const result = await first;
    expect(result.itemsUpserted).toBe(1);
    expect(isConnectorSyncActive(source.id)).toBe(false);

    state.pause = undefined;
    state.pauseAfter = undefined;
    const again = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(again.itemsSkipped).toBe(1);
  });

  test("unknown sources and unregistered plugins fail cleanly without leaking the lock", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    await expect(
      syncConnectorSource({ engine, signer: human, store, registry, sourceId: "conn_missing" }),
    ).rejects.toThrow(/not found/);
    expect(isConnectorSyncActive("conn_missing")).toBe(false);

    const source = store.create({ pluginId: "ghost", scopeId, name: "Ghost", config: {} });
    await expect(
      syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id }),
    ).rejects.toThrow(/not registered/);
    expect(isConnectorSyncActive(source.id)).toBe(false);
  });

  test("a metadata-only update RETAINS every unchanged chunk (no tombstone wipe)", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const paragraph = (index: number) =>
      `Paragraph ${index} marker: ${"body text about invoices and embeddings. ".repeat(45)}`.trim();
    const body = Array.from({ length: 6 }, (_value, index) => paragraph(index + 1)).join("\n\n");
    const content = (tag: string) => `# Big invoice\nTags: ${tag}\n\n${body}`;
    const state: DemoState = {
      docs: new Map([["1", { title: "Big invoice", content: content("finance") }]]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });

    const first = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(first.itemsUpserted).toBe(1);
    const before = activeForSource(engine, scopeId, "demo://acme/1");
    expect(before.length).toBeGreaterThanOrEqual(7);

    // Only the header/tag line changes: every body chunk is byte-identical.
    state.docs.set("1", { title: "Big invoice", content: content("finance, archive") });
    const second = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(second.itemsUpserted).toBe(1);
    expect(second.itemsBlocked).toBe(0);

    const after = activeForSource(engine, scopeId, "demo://acme/1");
    expect(after.length).toBe(before.length);
    for (let index = 1; index <= 6; index += 1) {
      expect(after.some((record) => record.content?.includes(`Paragraph ${index} marker`))).toBe(true);
    }
    expect(after.some((record) => record.content?.includes("Tags: finance, archive"))).toBe(true);
    expect(after.some((record) => record.content?.includes("Tags: finance\n"))).toBe(false);

    const recalled = await engine.recall({ scopeId, query: "Paragraph 4 marker", k: 5 });
    expect(recalled.items.some((item) => item.content.includes("Paragraph 4 marker"))).toBe(true);
  });

  test("deletes and updates retract the exact URI only (documents/42 vs documents/420)", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const docBody = (name: string) =>
      [`# ${name}`, "", `Intro for ${name}.`, "", `${name} detail one.`, "", `${name} detail two.`].join("\n");
    const state: DemoState = {
      docs: new Map([
        ["42", { title: "Doc 42", content: docBody("Doc forty-two") }],
        ["420", { title: "Doc 420", content: docBody("Doc four-twenty") }],
      ]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });
    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });

    const uri420 = "demo://acme/420";
    const before420 = activeForSource(engine, scopeId, uri420);
    expect(before420.length).toBeGreaterThan(0);

    // Update 42: 420 must be untouched (substring prefix would have clobbered it).
    state.docs.set("42", { title: "Doc 42", content: docBody("Doc forty-two updated") });
    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(activeForSource(engine, scopeId, uri420).map((record) => record.id).sort()).toEqual(
      before420.map((record) => record.id).sort(),
    );

    // Delete 42: 420 must keep 100% of its chunks and stay recallable.
    state.docs.delete("42");
    state.deletes = ["42"];
    const deleted = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(deleted.itemsDeleted).toBe(1);
    expect(activeForSource(engine, scopeId, "demo://acme/42")).toHaveLength(0);
    expect(activeForSource(engine, scopeId, uri420).map((record) => record.id).sort()).toEqual(
      before420.map((record) => record.id).sort(),
    );
    const recalled = await engine.recall({ scopeId, query: "Doc four-twenty detail two", k: 5 });
    expect(recalled.items.some((item) => item.content.includes("Doc four-twenty"))).toBe(true);
  });

  test("blocked writes are surfaced instead of silently dropped", async () => {
    const { engine, human, store, registry, scopeId } = setup();
    const state: DemoState = {
      docs: new Map([["1", { title: "Doc", content: "# Doc\n\nvalue that a tombstone covers." }]]),
      deletes: [],
    };
    registry.register(createDemoPlugin(state));
    const source = store.create({ pluginId: "demo", scopeId, name: "Demo", config: { repo: "x" } });
    await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    const [record] = activeForSource(engine, scopeId, "demo://acme/1");
    expect(record).toBeDefined();

    // Tombstone + retract the exact chunk text, then force a full re-record pass.
    engine.forget(
      {
        scopeId,
        evidenceId: record!.id,
        value: record!.content as string,
        reason: "test tombstone",
      },
      human,
    );
    store.saveCursor(source.id, { itemHashes: {} });
    const second = await syncConnectorSource({ engine, signer: human, store, registry, sourceId: source.id });
    expect(second.itemsBlocked).toBeGreaterThan(0);
    expect(store.get(source.id)?.lastError ?? "").toContain("blocked");
  });
});
