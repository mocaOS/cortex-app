/**
 * p103-32 (Lane 8, negative counterexample): interrupted / truncated connector
 * enumeration walks must preserve every unseen previously-synced item (zero
 * withdrawals, zero tombstones) and the sync outcome must explicitly report a
 * partial enumeration (partialSweep=true or enumerationComplete=false) with
 * uncertain freshness. Includes a matched complete-walk recovery control.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  ConnectorRegistry,
  ConnectorSourceStore,
  SourceFreshnessLedger,
  createNextcloudPlugin,
  syncConnectorSource,
  type ConnectorDeltaEvent,
  type ConnectorPlugin,
  type ConnectorSyncOutcome,
} from "../src/index.ts";

const BASE_TIME = 1_700_000_000_000;

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) (cleanups.pop() as () => void)();
});

// ---------------------------------------------------------------------------
// Assertions shared by every counterexample
// ---------------------------------------------------------------------------

function activeIds(engine: CortexEngine, scopeId: string, sourceUri: string): string[] {
  return engine
    .listEvidenceBySource(scopeId, sourceUri, 500)
    .filter((record) => record.sourceUri === sourceUri)
    .map((record) => record.id)
    .sort();
}

function tombstoneCount(engine: CortexEngine): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM tombstones")
    .get<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * The outcome must explicitly disclose that enumeration did not complete, and
 * the conservative reconcile plan must not withdraw anything.
 */
function expectPartialEnumerationReported(result: unknown): void {
  const record = result as Record<string, unknown>;
  const explicitlyPartial =
    record.partialSweep === true || record.enumerationComplete === false;
  expect(explicitlyPartial).toBe(true);
  if ("partialSweep" in record) expect(record.partialSweep).toBe(true);
  if ("enumerationComplete" in record) expect(record.enumerationComplete).toBe(false);

  const plan = record.reconcilePlan as
    | {
        completeSweep?: boolean;
        inferredDeletionBlocked?: boolean;
        counts?: { withdrawn?: number; deferred?: number };
        actions?: Array<{ kind?: string }>;
      }
    | undefined;
  expect(plan?.completeSweep).toBe(false);
  expect(plan?.counts?.withdrawn).toBe(0);
  expect(
    (plan?.actions ?? []).some((action) => action.kind === "withdraw"),
  ).toBe(false);

  // A sync that did not finish enumerating must never advertise fresh,
  // complete coverage.
  expect(record.freshnessTag).not.toBe("fresh");
}

function expectFreshOutcome(result: ConnectorSyncOutcome): void {
  const record = result as unknown as Record<string, unknown>;
  expect(record.partialSweep).not.toBe(true);
  expect(record.enumerationComplete).not.toBe(false);
  expect(result.reconcilePlan?.completeSweep).toBe(true);
}

// ---------------------------------------------------------------------------
// Minimal hermetic Nextcloud mock (PROPFIND Depth: 0|1 + GET)
// ---------------------------------------------------------------------------

interface MockFile {
  content: string;
  modified: string;
  etag: string;
  ocId: string;
}

interface MockState {
  username: string;
  appPassword: string;
  files: Map<string, MockFile>;
  failPropfindPaths: Set<string>;
  delayMs: number;
}

interface MockServer {
  state: MockState;
  baseUrl: string;
  host: string;
}

function putFile(mock: MockServer, relPath: string, content: string): MockFile {
  const file: MockFile = {
    content,
    modified: "Tue, 05 Mar 2024 08:30:00 GMT",
    etag: `"${sha256Hex(content).slice(0, 16)}"`,
    ocId: `oc-${sha256Hex(relPath).slice(0, 8)}`,
  };
  mock.state.files.set(relPath, file);
  return file;
}

function xml(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function decodeBasic(header: string | null): { username: string; password: string } | undefined {
  if (header === null || !header.startsWith("Basic ")) return undefined;
  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  const index = decoded.indexOf(":");
  if (index < 0) return undefined;
  return { username: decoded.slice(0, index), password: decoded.slice(index + 1) };
}

function davHref(username: string, relPath: string, isCollection: boolean): string {
  const root = `/remote.php/dav/files/${encodeURIComponent(username)}`;
  if (relPath.length === 0) return `${root}/`;
  const encoded = relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${root}/${encoded}${isCollection ? "/" : ""}`;
}

function multiStatus(state: MockState, relPath: string, withChildren: boolean): Response {
  const entries: Array<{ relPath: string; isCollection: boolean; file?: MockFile }> = [
    { relPath, isCollection: true },
  ];
  if (withChildren) {
    const prefix = relPath.length === 0 ? "" : `${relPath}/`;
    const collections = new Set<string>();
    for (const [path, file] of state.files) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.length === 0) continue;
      const slash = rest.indexOf("/");
      if (slash >= 0) {
        collections.add(rest.slice(0, slash));
        continue;
      }
      entries.push({ relPath: path, isCollection: false, file });
    }
    for (const name of [...collections].sort()) {
      entries.push({ relPath: `${prefix}${name}`, isCollection: true });
    }
  }
  const responses = entries.map((entry) => {
    const href = escapeXml(davHref(state.username, entry.relPath, entry.isCollection));
    const props: string[] = [
      entry.isCollection
        ? "<d:resourcetype><d:collection/></d:resourcetype>"
        : "<d:resourcetype/>",
    ];
    if (entry.file) {
      props.push(`<d:getetag>${escapeXml(entry.file.etag)}</d:getetag>`);
      props.push(`<d:getlastmodified>${escapeXml(entry.file.modified)}</d:getlastmodified>`);
      props.push(`<d:getcontentlength>${entry.file.content.length}</d:getcontentlength>`);
      props.push(`<oc:id>${escapeXml(entry.file.ocId)}</oc:id>`);
    }
    return [
      "  <d:response>",
      `    <d:href>${href}</d:href>`,
      "    <d:propstat><d:prop>",
      ...props.map((prop) => `      ${prop}`),
      "    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>",
      "  </d:response>",
    ].join("\n");
  });
  const body = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">',
    ...responses,
    "</d:multistatus>",
  ].join("\n");
  return xml(body, 207);
}

function startNextcloudMock(): MockServer {
  const state: MockState = {
    username: "alice",
    appPassword: "app-pass",
    files: new Map(),
    failPropfindPaths: new Set(),
    delayMs: 0,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (state.delayMs > 0) await Bun.sleep(state.delayMs);
      const credentials = decodeBasic(request.headers.get("authorization"));
      if (
        credentials === undefined ||
        credentials.username !== state.username ||
        credentials.password !== state.appPassword
      ) {
        return xml("<d:error><s:message>Unauthorized</s:message></d:error>", 401);
      }
      const marker = "/remote.php/dav/files/";
      if (!url.pathname.startsWith(marker)) return xml("<d:error/>", 404);
      const segments = url.pathname
        .slice(marker.length)
        .split("/")
        .map((segment) => {
          try {
            return decodeURIComponent(segment);
          } catch {
            return segment;
          }
        });
      if ((segments[0] ?? "") !== state.username) return xml("<d:error/>", 403);
      const relPath = segments.slice(1).join("/").replace(/\/+$/, "");
      if (request.method === "PROPFIND") {
        if (state.failPropfindPaths.has(relPath)) return xml("<d:error/>", 500);
        const depth = request.headers.get("depth") ?? "0";
        return multiStatus(state, relPath, depth === "1");
      }
      if (request.method === "GET") {
        const file = state.files.get(relPath);
        if (!file) return xml("<d:error/>", 404);
        return new Response(file.content, {
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return xml("<d:error/>", 405);
    },
  });
  cleanups.push(() => {
    server.stop(true);
  });
  const host = `127.0.0.1:${server.port}`;
  return { state, baseUrl: `http://${host}`, host };
}

function nextcloudUri(mock: MockServer, relPath: string): string {
  return `nextcloud://${mock.host}/alice/${relPath}`;
}

interface NextcloudHarness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  sourceId: string;
}

function nextcloudHarness(
  mock: MockServer,
  config: Record<string, unknown>,
  timeoutMs = 5_000,
): NextcloudHarness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:p103-32", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("p103-32-master-key"));
  const registry = new ConnectorRegistry();
  registry.register(createNextcloudPlugin({ timeoutMs }));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "nextcloud",
    scopeId,
    name: "Nextcloud",
    config,
    secrets: { appPassword: mock.state.appPassword },
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, sourceId: source.id };
}

// ---------------------------------------------------------------------------
// Scripted connector whose enumeration stops mid-listing (page / folder / timeout)
// ---------------------------------------------------------------------------

interface ScriptedDoc {
  externalId: string;
  content: string;
}

interface ScriptedState {
  docs: ScriptedDoc[];
  halted: boolean;
  /** Sweep metadata the plugin emits when its walk stops early. */
  haltMeta: { truncated?: boolean; sweepStatus?: "partial" | "aborted" | "error" };
}

function createScriptedPlugin(state: ScriptedState): ConnectorPlugin<Record<string, unknown>> {
  return {
    id: "p10332-scripted",
    label: "Scripted walk",
    description: "Stops enumeration mid-listing",
    configSchema: [],
    validateConfig(): void {},
    async verify(): Promise<{ ok: boolean; message: string }> {
      return { ok: true, message: "ok" };
    },
    async *fetchDelta(): AsyncIterable<ConnectorDeltaEvent> {
      for (const doc of state.docs) {
        if (state.halted && doc.externalId === "B") break;
        const event: ConnectorDeltaEvent = {
          kind: "upsert",
          doc: {
            externalId: doc.externalId,
            sourceUri: `demo://p10332/${doc.externalId}`,
            title: doc.externalId,
            content: doc.content,
            contentHash: sha256Hex(doc.content),
            metadata: { externalId: doc.externalId },
          },
          ...(state.halted ? state.haltMeta : {}),
        };
        yield event;
      }
    },
  };
}

interface ScriptedHarness {
  engine: CortexEngine;
  human: PrincipalKeypair;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  scopeId: string;
  sourceId: string;
}

function scriptedHarness(state: ScriptedState): ScriptedHarness {
  const engine = new CortexEngine();
  cleanups.push(() => engine.close());
  const human = generateKeypair("human:p103-32-scripted", "human");
  engine.registerPrincipal(human);
  const store = new ConnectorSourceStore(engine.db, Buffer.from("p103-32-scripted-key"));
  const registry = new ConnectorRegistry();
  registry.register(createScriptedPlugin(state));
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const source = store.create({
    pluginId: "p10332-scripted",
    scopeId,
    name: "Scripted",
    config: {},
    autoSyncMinutes: 60,
  });
  return { engine, human, store, registry, scopeId, sourceId: source.id };
}

// ---------------------------------------------------------------------------
// Counterexamples
// ---------------------------------------------------------------------------

describe("p103-32 connector partial-enumeration counterexamples", () => {
  test("Nextcloud maxFiles page cap mid-listing preserves unseen items and reports partial enumeration", async () => {
    const mock = startNextcloudMock();
    putFile(mock, "A.md", "# A\n\nfirst note marker alpha");
    putFile(mock, "B.md", "# B\n\nunseen note marker beta");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      defaultStaleAfterMs: 60_000,
      now: () => now,
    });
    const h = nextcloudHarness(mock, {
      baseUrl: mock.baseUrl,
      username: "alice",
      maxFiles: 500,
    });

    const first = await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });
    expect(first.itemsUpserted).toBe(2);

    const bUri = nextcloudUri(mock, "B.md");
    const bBefore = activeIds(h.engine, h.scopeId, bUri);
    expect(bBefore.length).toBeGreaterThan(0);
    const tombstonesBefore = tombstoneCount(h.engine);

    // Second pass: edit A so the first page yields one observed doc, then cap
    // the walk at 1 file so B (lexicographically next) is never enumerated.
    putFile(mock, "A.md", "# A\n\nfirst note marker alpha revised");
    h.store.update(h.sourceId, {
      config: { baseUrl: mock.baseUrl, username: "alice", maxFiles: 1 },
    });
    now += 1_000;

    const second = await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });

    // Preservation first: zero withdrawals, zero tombstones, evidence intact.
    expect(second.itemsDeleted).toBe(0);
    expect(activeIds(h.engine, h.scopeId, bUri)).toEqual(bBefore);
    expect(tombstoneCount(h.engine)).toBe(tombstonesBefore);

    // Explicit partial-enumeration report + uncertain freshness.
    expectPartialEnumerationReported(second);
    expect(second.freshnessTag).toBe("partial_sweep");
    expect(ledger.latest(h.sourceId)?.status).toBe("partial");
    const meta = ledger.recallMetadata(h.sourceId, now);
    expect(meta.completeCurrent).toBe(false);
    expect(meta.truncated).toBe(true);
  });

  test("Nextcloud maxFiles truncation during an explicit complete sweep never withdraws an unseen item", async () => {
    const mock = startNextcloudMock();
    putFile(mock, "A.md", "# A\n\nfirst note marker alpha");
    putFile(mock, "B.md", "# B\n\nunseen note marker beta");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      defaultStaleAfterMs: 60_000,
      now: () => now,
    });
    const h = nextcloudHarness(mock, {
      baseUrl: mock.baseUrl,
      username: "alice",
      maxFiles: 500,
    });

    await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });

    const bUri = nextcloudUri(mock, "B.md");
    const bBefore = activeIds(h.engine, h.scopeId, bUri);
    expect(bBefore.length).toBeGreaterThan(0);
    const tombstonesBefore = tombstoneCount(h.engine);

    putFile(mock, "A.md", "# A\n\nfirst note marker alpha revised");
    h.store.update(h.sourceId, {
      config: { baseUrl: mock.baseUrl, username: "alice", maxFiles: 1 },
    });
    now += 1_000;

    // Caller asks for a full-inventory sweep; because the walk hit maxFiles it
    // is still truncated and must fail closed instead of withdrawing B.
    const second = await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      sweepStatus: "complete",
      freshnessLedger: ledger,
    });

    expect(second.itemsDeleted).toBe(0);
    expect(activeIds(h.engine, h.scopeId, bUri)).toEqual(bBefore);
    expect(tombstoneCount(h.engine)).toBe(tombstonesBefore);

    expectPartialEnumerationReported(second);
    expect(second.freshnessTag).toBe("partial_sweep");
    expect(ledger.latest(h.sourceId)?.status).toBe("partial");
    const meta = ledger.recallMetadata(h.sourceId, now);
    expect(meta.completeCurrent).toBe(false);
    expect(meta.truncated).toBe(true);
  });

  test("Nextcloud partial folder failure preserves unseen items and reports partial enumeration", async () => {
    const mock = startNextcloudMock();
    putFile(mock, "Alpha/One.md", "# One\n\nalpha folder marker");
    putFile(mock, "Beta/Two.md", "# Two\n\nbeta folder marker");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      defaultStaleAfterMs: 60_000,
      now: () => now,
    });
    const h = nextcloudHarness(mock, {
      baseUrl: mock.baseUrl,
      username: "alice",
      folders: "/Alpha, /Beta",
    });

    await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });

    const betaUri = nextcloudUri(mock, "Beta/Two.md");
    const betaBefore = activeIds(h.engine, h.scopeId, betaUri);
    expect(betaBefore.length).toBeGreaterThan(0);
    const tombstonesBefore = tombstoneCount(h.engine);

    // One configured folder starts answering PROPFIND with HTTP 500 mid-walk;
    // the other folder is still healthy. Enumeration is partial.
    putFile(mock, "Alpha/One.md", "# One\n\nalpha folder marker revised");
    mock.state.failPropfindPaths.add("Beta");
    now += 1_000;

    let outcome: ConnectorSyncOutcome | undefined;
    let caught: unknown;
    try {
      outcome = await syncConnectorSource({
        engine: h.engine,
        signer: h.human,
        store: h.store,
        registry: h.registry,
        sourceId: h.sourceId,
        freshnessLedger: ledger,
      });
    } catch (error) {
      caught = error;
    }

    // Preservation holds even on the failure path.
    expect(activeIds(h.engine, h.scopeId, betaUri)).toEqual(betaBefore);
    expect(tombstoneCount(h.engine)).toBe(tombstonesBefore);

    // The sync must degrade to an explicit partial outcome, not throw away the
    // result (and never claim a complete sweep).
    expect(caught).toBeUndefined();
    expect(outcome).toBeDefined();
    expectPartialEnumerationReported(outcome);
    expect(outcome?.itemsDeleted).toBe(0);
    expect(outcome?.freshnessTag).toBe("partial_sweep");
    expect(ledger.latest(h.sourceId)?.status).toBe("partial");
  });

  test("Nextcloud request timeout mid-walk preserves unseen items and reports uncertain freshness", async () => {
    const mock = startNextcloudMock();
    putFile(mock, "A.md", "# A\n\nfirst note marker alpha");
    putFile(mock, "B.md", "# B\n\nunseen note marker beta");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      defaultStaleAfterMs: 60_000,
      now: () => now,
    });
    // Short per-request timeout; first sync runs with delay 0.
    const h = nextcloudHarness(
      mock,
      { baseUrl: mock.baseUrl, username: "alice" },
      250,
    );

    await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });

    const aUri = nextcloudUri(mock, "A.md");
    const bUri = nextcloudUri(mock, "B.md");
    const aBefore = activeIds(h.engine, h.scopeId, aUri);
    const bBefore = activeIds(h.engine, h.scopeId, bUri);
    expect(aBefore.length).toBeGreaterThan(0);
    expect(bBefore.length).toBeGreaterThan(0);
    const tombstonesBefore = tombstoneCount(h.engine);

    putFile(mock, "A.md", "# A\n\nfirst note marker alpha revised");
    mock.state.delayMs = 1_000;
    now += 1_000;

    let outcome: ConnectorSyncOutcome | undefined;
    let caught: unknown;
    try {
      outcome = await syncConnectorSource({
        engine: h.engine,
        signer: h.human,
        store: h.store,
        registry: h.registry,
        sourceId: h.sourceId,
        freshnessLedger: ledger,
      });
    } catch (error) {
      caught = error;
    }

    expect(activeIds(h.engine, h.scopeId, aUri)).toEqual(aBefore);
    expect(activeIds(h.engine, h.scopeId, bUri)).toEqual(bBefore);
    expect(tombstoneCount(h.engine)).toBe(tombstonesBefore);

    expect(caught).toBeUndefined();
    expect(outcome).toBeDefined();
    expectPartialEnumerationReported(outcome);
    expect(outcome?.itemsDeleted).toBe(0);
    const freshnessTag = outcome?.freshnessTag;
    expect(freshnessTag).toBeDefined();
    expect(["partial_sweep", "stale"]).toContain(freshnessTag as string);
    expect(ledger.recallMetadata(h.sourceId, now).completeCurrent).toBe(false);
  });

  for (const scenario of [
    {
      name: "page limit stops enumeration before page 2",
      haltMeta: { truncated: true },
      expectedFreshness: "partial_sweep",
    },
    {
      name: "partial folder failure ends enumeration after folder 1",
      haltMeta: { sweepStatus: "partial" as const },
      expectedFreshness: "partial_sweep",
    },
    {
      name: "per-request timeout interrupts enumeration on page 2",
      haltMeta: { truncated: true },
      expectedFreshness: "partial_sweep",
    },
  ] as const) {
    test(`scripted connector: ${scenario.name} preserves unseen items and reports partial enumeration`, async () => {
      const state: ScriptedState = {
        docs: [
          { externalId: "A", content: "page one marker alpha" },
          { externalId: "B", content: "page two unseen marker beta" },
        ],
        halted: false,
        haltMeta: scenario.haltMeta,
      };
      let now = BASE_TIME;
      const ledger = new SourceFreshnessLedger({
        defaultStaleAfterMs: 60_000,
        now: () => now,
      });
      const h = scriptedHarness(state);

      await syncConnectorSource({
        engine: h.engine,
        signer: h.human,
        store: h.store,
        registry: h.registry,
        sourceId: h.sourceId,
        freshnessLedger: ledger,
      });

      const bUri = "demo://p10332/B";
      const bBefore = activeIds(h.engine, h.scopeId, bUri);
      expect(bBefore.length).toBeGreaterThan(0);
      const tombstonesBefore = tombstoneCount(h.engine);

      // First page doc changes; enumeration then halts before page 2 (B).
      state.docs[0] = { externalId: "A", content: "page one marker alpha revised" };
      state.halted = true;
      now += 1_000;

      const second = await syncConnectorSource({
        engine: h.engine,
        signer: h.human,
        store: h.store,
        registry: h.registry,
        sourceId: h.sourceId,
        freshnessLedger: ledger,
      });

      expect(second.itemsDeleted).toBe(0);
      expect(activeIds(h.engine, h.scopeId, bUri)).toEqual(bBefore);
      expect(tombstoneCount(h.engine)).toBe(tombstonesBefore);

      expectPartialEnumerationReported(second);
      expect(second.freshnessTag).toBe(scenario.expectedFreshness);
      expect(ledger.latest(h.sourceId)?.status).toBe("partial");
      const meta = ledger.recallMetadata(h.sourceId, now);
      expect(meta.completeCurrent).toBe(false);
      expect(meta.truncated).toBe(true);
    });
  }

  // -------------------------------------------------------------------------
  // Matched complete-walk recovery control
  // -------------------------------------------------------------------------

  test("matched complete-walk control withdraws a genuinely deleted item and reports fresh complete coverage", async () => {
    const mock = startNextcloudMock();
    putFile(mock, "A.md", "# A\n\nkept note marker alpha");
    putFile(mock, "B.md", "# B\ndeleted note marker beta");
    let now = BASE_TIME;
    const ledger = new SourceFreshnessLedger({
      defaultStaleAfterMs: 60_000,
      now: () => now,
    });
    const h = nextcloudHarness(mock, {
      baseUrl: mock.baseUrl,
      username: "alice",
      maxFiles: 500,
    });

    const first = await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });
    expect(first.itemsUpserted).toBe(2);

    const aUri = nextcloudUri(mock, "A.md");
    const bUri = nextcloudUri(mock, "B.md");
    const aBefore = activeIds(h.engine, h.scopeId, aUri);
    const bBefore = activeIds(h.engine, h.scopeId, bUri);
    expect(aBefore.length).toBeGreaterThan(0);
    expect(bBefore.length).toBeGreaterThan(0);
    const tombstonesBefore = tombstoneCount(h.engine);

    // B is genuinely removed upstream; the complete walk sees every remaining
    // file, so withdrawing B is correct and A stays untouched.
    mock.state.files.delete("B.md");
    now += 1_000;

    const second = await syncConnectorSource({
      engine: h.engine,
      signer: h.human,
      store: h.store,
      registry: h.registry,
      sourceId: h.sourceId,
      freshnessLedger: ledger,
    });

    expect(second.itemsDeleted).toBe(1);
    expect(activeIds(h.engine, h.scopeId, bUri)).toHaveLength(0);
    expect(activeIds(h.engine, h.scopeId, aUri)).toEqual(aBefore);
    expect(tombstoneCount(h.engine)).toBe(tombstonesBefore + 1);

    expectFreshOutcome(second);
    expect(second.reconcilePlan?.counts.withdrawn).toBe(1);
    expect(second.reconcilePlan?.counts.deferred).toBe(0);
    expect(second.freshnessTag).toBe("fresh");
    expect(ledger.latest(h.sourceId)?.status).toBe("complete");
    const meta = ledger.recallMetadata(h.sourceId, now);
    expect(meta.completeCurrent).toBe(true);
    expect(meta.truncated).toBe(false);
  });
});
