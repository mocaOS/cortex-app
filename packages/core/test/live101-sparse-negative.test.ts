/**
 * p101-32 negative consumer test — Amplification lane, no-op boundary.
 *
 * A read or no-op refresh of a live managed question page must stay bounded
 * beside many unrelated beliefs, preserve siblings and a legacy metadata-mapped
 * page, and produce no new content version, belief, audit, vector or model /
 * deterministic-maintenance inferential work. The matched control edits one
 * claim and requires a single new page version, only the matching section
 * replaced, deterministic local maintenance work recorded, and all siblings
 * (including the legacy page and unrelated beliefs) byte-identical.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  listLearningWorkOrders,
  loadKnowledgePage,
  type Embedder,
  type PrincipalKeypair,
} from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 12);
const SLUG = "dispatch-routes";
const LEGACY_SLUG = "legacy-routes";
const MARKER = "live101-sparse-negative-marker";
const UNRELATED_COUNT = 180;
const MAX_PAGE_READ_ROWS = 96;
const MAX_PAGE_READ_BYTES = 48 * 1024;
const MAX_QUESTION_READ_ROWS = 140;
const MAX_QUESTION_READ_BYTES = 80 * 1024;

const ORDINARY_KEY = "dispatch.route.ordinary";
const COLD_KEY = "dispatch.route.cold";
const FRAGILE_KEY = "dispatch.route.fragile";
const ORDINARY_TEXT = `Ordinary parcels route through Blue depot. [${MARKER}:ordinary]`;
const COLD_TEXT = `Cold parcels route through Green depot. [${MARKER}:cold]`;
const FRAGILE_TEXT = `Fragile parcels route through White depot. [${MARKER}:fragile]`;
const REVISED_ORDINARY_TEXT = `Ordinary parcels route through Amber depot. [${MARKER}:ordinary-v2]`;
const LEGACY_TEXT = `Legacy metadata routed parcels through the old depot. [${MARKER}:legacy]`;
const FILLER =
  "This unrelated operational belief belongs to another area and must not be inspected while loading the sparse dispatch page. ";

const dirs: string[] = [];
const engines: CortexEngine[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function jsonBytes(value: unknown): number {
  if (value === undefined || value === null) return 0;
  try {
    const serialized = typeof value === "string" ? value : JSON.stringify(value);
    return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : 0;
  } catch {
    return 0;
  }
}

interface ReadStats {
  allCalls: number;
  getCalls: number;
  runCalls: number;
  rows: number;
  bytes: number;
}

interface ReadMeter {
  reset(): void;
  snapshot(): ReadStats;
  restore(): void;
}

/** Counts rows/bytes returned to the consumer plus gateway write calls. */
function meterGateway(engine: CortexEngine): ReadMeter {
  const gateway = engine.writeGateway;
  const originalAll = gateway.all;
  const originalGet = gateway.get;
  const originalRun = gateway.run;
  let allCalls = 0;
  let getCalls = 0;
  let runCalls = 0;
  let rows = 0;
  let bytes = 0;

  const wrappedAll = <T>(sql: string, params: unknown[] = []): T[] => {
    const result = originalAll.call(gateway, sql, params) as T[];
    allCalls += 1;
    rows += result.length;
    for (const row of result) bytes += jsonBytes(row);
    return result;
  };
  const wrappedGet = <T>(sql: string, params: unknown[] = []): T | undefined => {
    const result = originalGet.call(gateway, sql, params) as T | undefined;
    getCalls += 1;
    if (result !== undefined) {
      rows += 1;
      bytes += jsonBytes(result);
    }
    return result;
  };
  const wrappedRun = (
    sql: string,
    params: unknown[] = [],
  ): { changes: number; lastInsertRowid: number | bigint } => {
    runCalls += 1;
    return originalRun.call(gateway, sql, params);
  };

  gateway.all = wrappedAll as unknown as typeof gateway.all;
  gateway.get = wrappedGet as unknown as typeof gateway.get;
  gateway.run = wrappedRun as unknown as typeof gateway.run;

  return {
    reset() {
      allCalls = 0;
      getCalls = 0;
      runCalls = 0;
      rows = 0;
      bytes = 0;
    },
    snapshot() {
      return { allCalls, getCalls, runCalls, rows, bytes };
    },
    restore() {
      gateway.all = originalAll;
      gateway.get = originalGet;
      gateway.run = originalRun;
    },
  };
}

interface CountingEmbedder {
  embedder: Embedder;
  counts: { total: number; embed: number; embedBatch: number; embedSync: number };
}

/** Wraps the engine's configured inference embedder to count every call. */
function makeCountingEmbedder(): CountingEmbedder {
  const inner = new DeterministicMultilingualEmbedder(256);
  const counts = { total: 0, embed: 0, embedBatch: 0, embedSync: 0 };
  const embedder: Embedder = {
    id: inner.id,
    dim: inner.dim,
    async embed(text: string): Promise<Float32Array> {
      counts.total += 1;
      counts.embed += 1;
      return inner.embed(text);
    },
    async embedBatch(texts: string[]): Promise<Float32Array[]> {
      counts.total += 1;
      counts.embedBatch += 1;
      return inner.embedBatch(texts);
    },
    embedSync(text: string): Float32Array {
      counts.total += 1;
      counts.embedSync += 1;
      return inner.embedSync(text);
    },
  };
  return { embedder, counts };
}

/**
 * Counts deterministic local-maintenance embeddings that carry the fixture
 * marker. The engine creates its maintenance embedder internally, so the
 * prototype is observed only around the measured call and restored in finally;
 * filtering by the unique marker keeps other concurrent engines irrelevant.
 */
function meterLocalMaintenance(): { hits: string[]; restore(): void } {
  const proto = DeterministicMultilingualEmbedder.prototype;
  const original = proto.embedSync;
  const hits: string[] = [];
  proto.embedSync = function countedEmbedSync(
    this: DeterministicMultilingualEmbedder,
    text: string,
  ): Float32Array {
    if (text.includes(MARKER)) hits.push(text);
    return original.call(this, text);
  };
  return {
    hits,
    restore() {
      proto.embedSync = original;
    },
  };
}

type Page = ReturnType<typeof loadKnowledgePage>;

interface ContentSnapshot {
  mainPage: Page;
  legacyPage: Page;
  mainPageRows: Array<{ id: string; seq: number; content: string; contentHash: string; standing: string }>;
  legacyPageRows: Array<{ id: string; seq: number; content: string; contentHash: string; standing: string }>;
  beliefCount: number;
  beliefMaxSeq: number;
  auditCount: number;
  evidenceCount: number;
  vectorCount: number;
  questionRevision: string | null;
  learningSections: Array<{ sectionKey: string; fingerprint: string; beliefId: string | null }>;
  unrelatedDigest: string;
  workOrders: Array<{ id: string; status: string; kind: string; generation: number | undefined; attempt: number | undefined }>;
}

function contentSnapshot(engine: CortexEngine, scopeId: string): ContentSnapshot {
  const mainPage = loadKnowledgePage(engine, scopeId, SLUG);
  const legacyPage = loadKnowledgePage(engine, scopeId, LEGACY_SLUG);
  const beliefs = engine.listBeliefs(scopeId, true);
  const pageRowsFor = (slugValue: string) =>
    beliefs
      .filter((belief) => belief.metadata?.["pageSlug"] === slugValue)
      .map((belief) => ({
        id: belief.id,
        seq: belief.seq,
        content: belief.content,
        contentHash: belief.contentHash,
        standing: belief.standing,
      }))
      .sort((a, b) => a.seq - b.seq);
  const unrelated = beliefs
    .filter((belief) => belief.claimKey.startsWith("unrelated.note."))
    .sort((a, b) => a.seq - b.seq)
    .map((belief) => `${belief.id}:${belief.seq}:${belief.contentHash}:${belief.standing}`)
    .join("|");
  const questionRow = engine.writeGateway.get<{ revision: string }>(
    "SELECT revision FROM learning_questions WHERE scope_id = ? AND slug = ?",
    [scopeId, SLUG],
  );
  let learningSections: ContentSnapshot["learningSections"] = [];
  try {
    learningSections = engine.writeGateway
      .all<{ section_key: string; fingerprint: string; belief_id: string | null }>(
        "SELECT section_key, fingerprint, belief_id FROM learning_sections WHERE scope_id = ? AND slug = ? ORDER BY section_key",
        [scopeId, SLUG],
      )
      .map((row) => ({
        sectionKey: row.section_key,
        fingerprint: row.fingerprint,
        beliefId: row.belief_id,
      }));
  } catch {
    learningSections = [];
  }
  const vectorRow = engine.writeGateway.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM vectors WHERE scope_id = ?",
    [scopeId],
  );
  return {
    mainPage,
    legacyPage,
    mainPageRows: pageRowsFor(SLUG),
    legacyPageRows: pageRowsFor(LEGACY_SLUG),
    beliefCount: beliefs.length,
    beliefMaxSeq: Math.max(0, ...beliefs.map((belief) => belief.seq)),
    auditCount: engine.listAuditEntries(scopeId).length,
    evidenceCount: engine.listEvidence(scopeId, true, true).length,
    vectorCount: vectorRow?.count ?? 0,
    questionRevision: questionRow?.revision ?? null,
    learningSections,
    unrelatedDigest: unrelated,
    workOrders: engine.listWorkOrders(scopeId).map((order) => ({
      id: order.id,
      status: order.status,
      kind: order.kind,
      generation: order.generation,
      attempt: order.attempt,
    })),
  };
}

function sectionOf(page: Page, sectionKey: string) {
  const found = page.sections.find((section) => section.sectionKey === sectionKey);
  if (!found) throw new Error(`missing page section '${sectionKey}'`);
  return found;
}

function viewSection(view: ReturnType<CortexEngine["readQuestion"]>, sectionKey: string) {
  const found = view.sections.find((section) => section.sectionKey === sectionKey);
  if (!found) throw new Error(`missing question section '${sectionKey}'`);
  return found;
}

async function seedFact(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
  claimKey: string,
  content: string,
  uriSuffix: string,
) {
  const evidence = await engine.recordEvidence(
    { scopeId, content, sourceUri: `https://routes.example.test/${uriSuffix}` },
    signer,
  );
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey,
      content,
      derivedFrom: [evidence.id],
      quotes: [content],
    },
    signer,
  );
  return { evidence, belief };
}

async function settleLearningWork(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): Promise<void> {
  for (let pass = 0; pass < 4; pass += 1) {
    const result = await engine.drainLearningIntents(scopeId, 10, signer);
    if (result.processed === 0) return;
  }
  throw new Error("learning work did not settle before the no-op measurement");
}

describe("p101 sparse amplification negative controls", () => {
  test("no-op refresh stays bounded and content/inference free; matched edit advances one version", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-sparse-negative-"));
    dirs.push(dir);
    const clock = { now: T0 };
    const counting = makeCountingEmbedder();
    const engine = new CortexEngine({
      dbPath: join(dir, "cortex.db"),
      now: () => clock.now,
      embedder: counting.embedder,
    });
    engines.push(engine);
    const human = generateKeypair("human:live101-sparse-negative", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "live101 sparse negative", kind: "private" }, human).id;

    expect(
      engine.configureLearning(
        scopeId,
        { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" },
        human,
      ).changed,
    ).toBe(true);
    engine.grantContinuity(scopeId, human.principalId);

    const ordinary = await seedFact(engine, scopeId, human, ORDINARY_KEY, ORDINARY_TEXT, "ordinary");
    const cold = await seedFact(engine, scopeId, human, COLD_KEY, COLD_TEXT, "cold");
    const fragile = await seedFact(engine, scopeId, human, FRAGILE_KEY, FRAGILE_TEXT, "fragile");
    engine.defineQuestion(
      {
        scopeId,
        slug: SLUG,
        title: "Dispatch routes",
        question: "Where do parcels route?",
        sections: [
          { sectionKey: "ordinary", heading: "Ordinary parcels", claimKeys: [ORDINARY_KEY] },
          { sectionKey: "cold", heading: "Cold parcels", claimKeys: [COLD_KEY] },
          { sectionKey: "fragile", heading: "Fragile parcels", claimKeys: [FRAGILE_KEY] },
        ],
      },
      human,
    );
    const initialPreview = engine.previewQuestion(scopeId, SLUG);
    expect([...initialPreview.changed].sort()).toEqual(["cold", "fragile", "ordinary"]);
    const initialView = await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);
    expect(viewSection(initialView, "ordinary")).toMatchObject({
      status: "active",
      text: ORDINARY_TEXT,
      supportIds: [ordinary.belief.id],
    });
    expect(viewSection(initialView, "cold")).toMatchObject({ status: "active", text: COLD_TEXT });
    expect(viewSection(initialView, "fragile")).toMatchObject({ status: "active", text: FRAGILE_TEXT });
    await settleLearningWork(engine, scopeId, human);
    expect(listLearningWorkOrders(engine, scopeId, 10)).toHaveLength(0);

    const initialPage = loadKnowledgePage(engine, scopeId, SLUG);
    expect(initialPage.version).toBe(1);
    expect(initialPage.sections.map((section) => section.sectionKey)).toEqual([
      "ordinary",
      "cold",
      "fragile",
    ]);

    // Legacy metadata-mapped page: no page:<slug> claim key at all; only the
    // pageSlug/pageTitle/sectionKey/heading/pageQuotes-style metadata and a
    // legacy metadata.quotes string that must still reconstruct quotes.
    const legacyEvidence = await engine.recordEvidence(
      { scopeId, content: LEGACY_TEXT, sourceUri: "https://routes.example.test/legacy" },
      human,
    );
    const legacyBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: "legacy.route.section",
        content: LEGACY_TEXT,
        derivedFrom: [legacyEvidence.id],
        quotes: [LEGACY_TEXT],
        metadata: {
          pageSlug: LEGACY_SLUG,
          pageTitle: "Legacy Routes",
          sectionKey: "legacy",
          heading: "Legacy routes",
          pageOrder: 0,
          pageSection: true,
          pageOrigin: "manual",
          pageManaged: false,
          derivedFromIds: [legacyEvidence.id],
          quotes: [LEGACY_TEXT],
        },
      },
      human,
    );
    const legacyPage = loadKnowledgePage(engine, scopeId, LEGACY_SLUG);
    expect(legacyPage).toMatchObject({
      scopeId,
      slug: LEGACY_SLUG,
      title: "Legacy Routes",
      version: 1,
    });
    expect(legacyPage.sections).toHaveLength(1);
    expect(legacyPage.sections[0]).toMatchObject({
      sectionKey: "legacy",
      heading: "Legacy routes",
      body: LEGACY_TEXT,
      beliefId: legacyBelief.id,
      derivedFromIds: [legacyEvidence.id],
      quotes: [{ evidenceId: legacyEvidence.id, quote: LEGACY_TEXT }],
    });

    const unrelatedEvidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Unrelated operations policy evidence.",
        sourceUri: "https://routes.example.test/unrelated",
      },
      human,
    );
    const filler = FILLER.repeat(4);
    const batch = await engine.assertBeliefBatch(
      Array.from({ length: UNRELATED_COUNT }, (_, index) => ({
        scopeId,
        kind: "fact" as const,
        claimKey: `unrelated.note.${index}`,
        content: `Unrelated operations note ${index}. ${filler}`,
        derivedFrom: [unrelatedEvidence.id],
      })),
      human,
    );
    expect(batch.failed).toEqual([]);
    expect(batch.beliefs).toHaveLength(UNRELATED_COUNT);

    const meter = meterGateway(engine);
    cleanups.push(() => meter.restore());
    try {
      const beforeNoop = contentSnapshot(engine, scopeId);
      expect(beforeNoop.mainPage.version).toBe(1);
      expect(beforeNoop.unrelatedDigest.split("|")).toHaveLength(UNRELATED_COUNT);

      counting.counts.total = 0;
      const localNoop = meterLocalMaintenance();
      let noopLocalHits: string[] = [];
      let steadyPreviewRevision = "";
      const zeroReadStats = (): ReadStats => ({
        allCalls: 0,
        getCalls: 0,
        runCalls: 0,
        rows: 0,
        bytes: 0,
      });
      let loadStats: ReadStats = zeroReadStats();
      let legacyLoadStats: ReadStats = zeroReadStats();
      let previewStats: ReadStats = zeroReadStats();
      let readStats: ReadStats = zeroReadStats();
      let refreshStats: ReadStats = zeroReadStats();
      try {
        meter.reset();
        const noopLoad = loadKnowledgePage(engine, scopeId, SLUG);
        loadStats = meter.snapshot();
        expect(noopLoad).toEqual(beforeNoop.mainPage);
        expect(noopLoad.version).toBe(1);
        expect(loadStats.rows).toBeGreaterThan(0);
        expect(loadStats.rows).toBeLessThanOrEqual(MAX_PAGE_READ_ROWS);
        expect(loadStats.bytes).toBeLessThanOrEqual(MAX_PAGE_READ_BYTES);
        expect(loadStats.rows).toBeLessThan(UNRELATED_COUNT / 2);

        meter.reset();
        const noopLegacy = loadKnowledgePage(engine, scopeId, LEGACY_SLUG);
        legacyLoadStats = meter.snapshot();
        expect(noopLegacy).toEqual(beforeNoop.legacyPage);
        expect(legacyLoadStats.rows).toBeLessThanOrEqual(MAX_PAGE_READ_ROWS);
        expect(legacyLoadStats.bytes).toBeLessThanOrEqual(MAX_PAGE_READ_BYTES);

        meter.reset();
        const steadyPreview = engine.previewQuestion(scopeId, SLUG);
        previewStats = meter.snapshot();
        expect(steadyPreview.changed).toEqual([]);
        expect(steadyPreview.revision).toBe(initialView.revision);
        expect(previewStats.rows).toBeLessThanOrEqual(MAX_QUESTION_READ_ROWS);
        expect(previewStats.bytes).toBeLessThanOrEqual(MAX_QUESTION_READ_BYTES);
        steadyPreviewRevision = steadyPreview.revision;

        meter.reset();
        const steadyRead = engine.readQuestion(scopeId, SLUG);
        readStats = meter.snapshot();
        expect(steadyRead).toEqual(initialView);
        expect(readStats.rows).toBeLessThanOrEqual(MAX_QUESTION_READ_ROWS);
        expect(readStats.bytes).toBeLessThanOrEqual(MAX_QUESTION_READ_BYTES);

        meter.reset();
        const noopView = await engine.refreshQuestion(scopeId, SLUG, steadyPreviewRevision, human);
        refreshStats = meter.snapshot();
        expect(noopView).toEqual(steadyRead);
        expect(refreshStats.runCalls).toBe(0);
        expect(refreshStats.rows).toBeLessThanOrEqual(MAX_QUESTION_READ_ROWS);
        expect(refreshStats.bytes).toBeLessThanOrEqual(MAX_QUESTION_READ_BYTES);

        meter.reset();
        const drainNoop = await engine.drainLearningIntents(scopeId, 10, human);
        expect(drainNoop.processed).toBe(0);
        expect(drainNoop.completed).toEqual([]);
        expect(drainNoop.proposed).toBe(0);
        expect(drainNoop.failed).toEqual([]);
        noopLocalHits = [...localNoop.hits];
      } finally {
        localNoop.restore();
      }

      const afterNoop = contentSnapshot(engine, scopeId);
      expect(afterNoop).toEqual(beforeNoop);
      expect(counting.counts.total).toBe(0);
      expect(noopLocalHits).toEqual([]);

      // Matched control: one real superseding edit must be observed by the same
      // instrumentation as a new content version, local maintenance work and
      // unchanged siblings. The configured model embedder call count proves the
      // inference meter is armed before it is reset for the refresh itself.
      const modelCallsBeforeEdit = counting.counts.total;
      clock.now = T0 + 10_000;
      const revisedEvidence = await engine.recordEvidence(
        {
          scopeId,
          content: REVISED_ORDINARY_TEXT,
          sourceUri: "https://routes.example.test/ordinary-v2",
        },
        human,
      );
      const revisedBelief = await engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: ORDINARY_KEY,
          content: REVISED_ORDINARY_TEXT,
          derivedFrom: [revisedEvidence.id],
          quotes: [REVISED_ORDINARY_TEXT],
          operation: "supersede",
          validAt: clock.now,
        },
        human,
      );
      expect(counting.counts.total).toBeGreaterThan(modelCallsBeforeEdit);
      counting.counts.total = 0;

      const beforeControl = contentSnapshot(engine, scopeId);
      meter.reset();
      const controlPreview = engine.previewQuestion(scopeId, SLUG);
      const controlPreviewStats = meter.snapshot();
      expect(controlPreview.changed).toEqual(["ordinary"]);
      expect(controlPreview.revision).not.toBe(initialPreview.revision);
      expect(controlPreviewStats.rows).toBeLessThanOrEqual(MAX_QUESTION_READ_ROWS);
      expect(controlPreviewStats.bytes).toBeLessThanOrEqual(MAX_QUESTION_READ_BYTES);

      const localControl = meterLocalMaintenance();
      let controlView: ReturnType<CortexEngine["readQuestion"]> = initialView;
      let controlRefreshStats: ReadStats = zeroReadStats();
      let controlLocalHits: string[] = [];
      try {
        meter.reset();
        controlView = await engine.refreshQuestion(scopeId, SLUG, controlPreview.revision, human);
        controlRefreshStats = meter.snapshot();
        controlLocalHits = [...localControl.hits];
      } finally {
        localControl.restore();
      }
      expect(controlRefreshStats.runCalls).toBeGreaterThan(0);
      expect(controlLocalHits.length).toBeGreaterThan(0);
      expect(counting.counts.total).toBe(0);
      expect(viewSection(controlView, "ordinary")).toMatchObject({
        status: "active",
        text: REVISED_ORDINARY_TEXT,
        supportIds: [revisedBelief.id],
      });
      expect(viewSection(controlView, "cold")).toMatchObject({
        status: "active",
        text: COLD_TEXT,
        supportIds: [cold.belief.id],
      });
      expect(viewSection(controlView, "fragile")).toMatchObject({
        status: "active",
        text: FRAGILE_TEXT,
        supportIds: [fragile.belief.id],
      });

      const afterControl = contentSnapshot(engine, scopeId);
      expect(afterControl.mainPage.version).toBe(beforeControl.mainPage.version + 1);
      expect(sectionOf(afterControl.mainPage, "ordinary").body).toBe(REVISED_ORDINARY_TEXT);
      expect(beforeControl.mainPage.sections.some((section) => section.sectionKey === "ordinary")).toBe(false);
      expect(JSON.stringify(beforeControl.mainPage)).not.toContain(ORDINARY_TEXT);
      expect(sectionOf(afterControl.mainPage, "ordinary").beliefId).not.toBe(
        sectionOf(beforeNoop.mainPage, "ordinary").beliefId,
      );
      expect(sectionOf(afterControl.mainPage, "cold")).toEqual(
        sectionOf(beforeControl.mainPage, "cold"),
      );
      expect(sectionOf(afterControl.mainPage, "fragile")).toEqual(
        sectionOf(beforeControl.mainPage, "fragile"),
      );
      expect(afterControl.legacyPage).toEqual(beforeControl.legacyPage);
      expect(afterControl.unrelatedDigest).toBe(beforeControl.unrelatedDigest);
      expect(afterControl.beliefCount).toBeGreaterThan(beforeControl.beliefCount);
      expect(afterControl.auditCount).toBeGreaterThan(beforeControl.auditCount);
      expect(afterControl.mainPageRows.length).toBeGreaterThan(beforeControl.mainPageRows.length);

      // A second no-op after the real edit must still settle without another
      // version or inference even when a selector refresh intent is pending.
      const postPreview = engine.previewQuestion(scopeId, SLUG);
      expect(postPreview.changed).toEqual([]);
      counting.counts.total = 0;
      const localPost = meterLocalMaintenance();
      let postLocalHits: string[] = [];
      try {
        const postView = await engine.refreshQuestion(scopeId, SLUG, postPreview.revision, human);
        postLocalHits = [...localPost.hits];
        expect(postView).toEqual(controlView);
      } finally {
        localPost.restore();
      }
      expect(postLocalHits).toEqual([]);
      expect(counting.counts.total).toBe(0);
      expect(loadKnowledgePage(engine, scopeId, SLUG).version).toBe(afterControl.mainPage.version);
    } finally {
      meter.restore();
    }
  }, 60_000);
});
