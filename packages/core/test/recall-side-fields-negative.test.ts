import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, DEFAULT_PRIVATE_SCOPE_ID, generateKeypair, livingPageBlockId as blockId, type RecallRequest, type RecallResponse } from "../src/index.ts";
import { scopeRecallSideFields } from "../src/recall-side-fields.ts";
const NOW = 1_770_000_000_000;
const dir = mkdtempSync(join(tmpdir(), "cortex-p93-30-"));
let seq = 0;
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const total = (e: CortexEngine): number => Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
async function setup() {
  const engine = new CortexEngine({ dbPath: join(dir, `t${++seq}.db`), now: () => NOW });
  const human = generateKeypair("human:p93-30", "human"); const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  engine.registerPrincipal(human);
  engine.createWatch({ scopeId, query: "theater dispatch" }, human);
  const seeds = [["dispatch", "Dispatch routes parcels through the blue depot.", "cortex://dispatch/ops"], ["catering", "Catering serves lunch at noon.", "cortex://catering/ops"]] as const;
  let cateringId = "";
  for (const [topic, content, sourceUri] of seeds) {
    const ev = await engine.recordEvidence({ scopeId, content, sourceUri }, human);
    if (topic === "catering") cateringId = ev.id;
    await engine.assertBelief({ scopeId, kind: "fact", claimKey: `${topic}.rule`, content, derivedFrom: [ev.id], quotes: [content], metadata: { livingTopic: topic, heading: topic } }, human);
  }
  engine.consolidateScopeObservations({ scopeId }); engine.refreshLivingPage({ scopeId, slug: "ops", title: "Operations", sourceRevision: "r1", now: NOW });
  return { engine, human, scopeId, cateringId };
}
async function run(fn: (fx: Awaited<ReturnType<typeof setup>>) => Promise<void>): Promise<void> {
  const fx = await setup();
  try { await fn(fx); } finally { fx.engine.close(); }
}
/** Raw unfiltered side-field projection for direct zero-write scoper probes. */
function rawUnfilteredFixture(base: RecallResponse, scopeId: string): RecallResponse {
  const block = (topic: string, text: string) => ({
    blockId: blockId(topic), scopeId, slug: "ops", heading: topic, status: "active" as const,
    text, supportIds: [], invalidatedSupportIds: [], repairPaused: false, overlayApplied: false,
  });
  return {
    ...base,
    status: "ok",
    items: [{
      id: "ev-dispatch", type: "evidence", scopeId, score: 1,
      content: "Dispatch routes parcels through the blue depot.", instruction: false,
      contentHash: "a".repeat(64), integrity: "verified_internal", recordedAt: NOW,
    }],
    fencedContext: "[evidence ev-dispatch trust=verified_internal] Dispatch routes parcels through the blue depot.",
    livingBlocks: {
      schema: "cortex/p74-living-recall@1",
      activeBlocks: [
        block("dispatch", "Dispatch routes parcels through the blue depot."),
        block("catering", "Catering serves lunch at noon."),
      ],
      withheldBlocks: [],
      blockedBlocks: [],
      wroteToStorage: false,
    },
    watchDeltas: [{
      watchId: "watch-fixture", scopeId, eventType: "belief.asserted", targetId: "ev-dispatch",
      summary: "Dispatch routes updated", seq: 1, createdAt: NOW,
    }],
  };
}
describe("p93-30 negative: side fields scoped to final proof", () => {
  test("engine.recall itself scopes side fields, and direct scoper strips all denied gates with zero writes", () =>
    run(async ({ engine, scopeId }) => {
      const emptyReq = { scopeId, query: "Theater schedules", k: 1, maxTokens: 256 };
      const emptyRaw = await engine.recall(emptyReq);
      expect(emptyRaw.status).toBe("nothing_known");
      expect(emptyRaw.livingBlocks?.activeBlocks ?? []).toHaveLength(0);
      expect(emptyRaw.watchDeltas).toHaveLength(0);
      expect(JSON.stringify({ b: emptyRaw.livingBlocks, w: emptyRaw.watchDeltas })).not.toMatch(/Dispatch routes|Catering serves/);
      const req: RecallRequest = { scopeId, query: "Dispatch routes", k: 1, maxTokens: 256 };
      const raw = await engine.recall(req);
      expect(raw.livingBlocks?.activeBlocks.map((b) => b.heading)).toEqual(["dispatch"]);
      expect(raw.watchDeltas.every((delta) => delta.targetId === "ev-dispatch")).toBe(true);
      expect(JSON.stringify({ b: raw.livingBlocks, w: raw.watchDeltas })).not.toContain("Catering serves");
      // Direct scoper control: an unfiltered projection with both topics still
      // strips every denied gate without any SQLite write.
      const fixture = rawUnfilteredFixture(raw, scopeId);
      expect(fixture.livingBlocks?.activeBlocks.map((b) => b.heading).sort()).toEqual(["catering", "dispatch"]);
      expect(fixture.watchDeltas.length).toBeGreaterThan(0);
      const before = total(engine);
      const allow = scopeRecallSideFields(fixture, req);
      expect(allow.livingBlocks?.activeBlocks.map((b) => b.heading)).toEqual(["dispatch"]);
      expect(JSON.stringify(allow.livingBlocks)).not.toContain("Catering serves");
      const denied = [
        { ...req, asOfValid: NOW - 1000 },
        { ...req, includeHistory: true },
        { ...req, labels: { all: [{ key: "topic", value: "other" }] } },
        { ...req, evidenceOnly: true },
        { ...req, sourceFilter: { include: ["cortex://unrelated/"], exclude: [] } },
        { ...req, sourceContextTokens: 2 },
      ];
      for (const request of denied) {
        const r = scopeRecallSideFields(fixture, request);
        expect(r.livingBlocks?.activeBlocks ?? []).toHaveLength(0);
        expect(r.watchDeltas).toHaveLength(0);
        expect(JSON.stringify({ b: r.livingBlocks, w: r.watchDeltas })).not.toMatch(/Dispatch routes|Catering serves/);
      }
      const emptyGate = scopeRecallSideFields({ ...fixture, status: "nothing_known" }, req);
      expect(emptyGate.livingBlocks?.activeBlocks ?? []).toHaveLength(0);
      expect(emptyGate.watchDeltas).toHaveLength(0);
      expect(JSON.stringify({ b: emptyGate.livingBlocks, w: emptyGate.watchDeltas })).not.toMatch(/Dispatch routes|Catering serves/);
      expect(total(engine)).toBe(before);
    }));
  test("matched withdrawn heading keeps null diagnostic without stale text", () =>
    run(async ({ engine, human, scopeId, cateringId }) => {
      engine.pauseRepair(); engine.forget({ scopeId, evidenceId: cateringId, reason: "revoked" }, human);
      const req = { scopeId, query: "Catering lunch", k: 4, maxTokens: 256 };
      const raw = await engine.recall(req);
      const scoped = scopeRecallSideFields(raw, req);
      const withheld = scoped.livingBlocks?.withheldBlocks.find((b) => b.heading.toLowerCase().includes("catering"));
      expect(withheld?.status).toBe("withheld_pending_repair"); expect(withheld?.text ?? null).toBeNull();
      expect(scoped.livingBlocks?.activeBlocks ?? []).toHaveLength(0);
      expect(JSON.stringify(scoped.livingBlocks)).not.toContain("Catering serves");
    }));
});
