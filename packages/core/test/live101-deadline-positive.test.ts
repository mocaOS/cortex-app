import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  listLearningWorkOrders,
} from "../src/index.ts";
import { enqueueDueQuestions } from "../src/question-deadlines.ts";

const T0 = Date.UTC(2026, 11, 28, 12, 0, 0);
const EFFECTIVE_AT = T0 + 60_000;
const SLUG = "atlas-maintenance";
const SCHEDULE_KEY = "atlas.maintenance.schedule";
const EXCEPTION_KEY = "atlas.maintenance.exception";
const BASELINE_TEXT = "Atlas maintenance is scheduled for Monday.";
const EXCEPTION_TEXT = "Atlas maintenance is excepted for the holiday window.";

const dirs: string[] = [];
const engines: CortexEngine[] = [];

afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // Already closed by the test before reopening the store.
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-live101-deadline-positive-"));
  dirs.push(dir);
  return dir;
}

function openStore(dbPath: string, clock: { value: number }): CortexEngine {
  const engine = new CortexEngine({ dbPath, now: () => clock.value });
  engines.push(engine);
  return engine;
}

function section(view: ReturnType<CortexEngine["readQuestion"]>, key: string) {
  const found = view.sections.find((entry) => entry.sectionKey === key);
  if (!found) throw new Error(`missing question section '${key}'`);
  return found;
}

describe("live101 deadline positive: scheduled exception appears only when effective", () => {
  test("clock crossing the effective boundary triggers repair without new ingestion, and repeated or unrelated sweeps do not duplicate work", async () => {
    const dbPath = join(tempDir(), "cortex.sqlite");
    const clock = { value: T0 };
    const human = generateKeypair("human:live101-deadline-positive", "human");
    let engine = openStore(dbPath, clock);
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "live101 deadline positive", kind: "private" }, human);
    const scopeId = scope.id;

    const scheduleEvidence = await engine.recordEvidence({
      scopeId,
      content: BASELINE_TEXT,
      sourceUri: "https://docs.example.test/atlas/maintenance",
    }, human);
    const scheduleBelief = await engine.assertBelief({
      scopeId,
      kind: "fact",
      claimKey: SCHEDULE_KEY,
      content: BASELINE_TEXT,
      derivedFrom: [scheduleEvidence.id],
      quotes: [BASELINE_TEXT],
    }, human);

    engine.defineQuestion({
      scopeId,
      slug: SLUG,
      title: "Atlas maintenance",
      question: "When is Atlas maintenance and what exception applies?",
      sections: [
        { sectionKey: "schedule", heading: "Schedule", claimKeys: [SCHEDULE_KEY] },
        { sectionKey: "exception", heading: "Exception", claimKeys: [EXCEPTION_KEY] },
      ],
    }, human);

    const initialPreview = engine.previewQuestion(scopeId, SLUG);
    const initial = await engine.refreshQuestion(scopeId, SLUG, initialPreview.revision, human);
    expect(section(initial, "schedule")).toMatchObject({
      status: "active",
      text: BASELINE_TEXT,
      supportIds: [scheduleBelief.id],
    });
    expect(section(initial, "exception")).toMatchObject({
      status: "unknown",
      text: null,
      supportIds: [],
    });

    const refreshOrders = () =>
      engine.listWorkOrders(scopeId, { kind: "learning.refresh_question" });
    const openRefreshOrders = () =>
      refreshOrders().filter(
        (order) => order.status === "open" && order.operation["target"] === SLUG,
      );

    // Record the exception now, but schedule its validity start in the future.
    clock.value = T0 + 10;
    const exceptionEvidence = await engine.recordEvidence({
      scopeId,
      content: EXCEPTION_TEXT,
      sourceUri: "https://docs.example.test/atlas/exception",
    }, human);
    const exceptionBelief = await engine.assertBelief({
      scopeId,
      kind: "fact",
      claimKey: EXCEPTION_KEY,
      content: EXCEPTION_TEXT,
      derivedFrom: [exceptionEvidence.id],
      quotes: [EXCEPTION_TEXT],
      validAt: EFFECTIVE_AT,
    }, human);

    // Before its effective time the exception is not visible, even after the
    // write-triggered refresh has settled.
    const beforeEffective = section(engine.readQuestion(scopeId, SLUG), "exception");
    expect(beforeEffective.status).not.toBe("active");
    expect(beforeEffective.text).toBeNull();
    const warm = await engine.drainLearningIntents(scopeId, 25, human);
    expect(warm.failed).toEqual([]);
    expect(openRefreshOrders()).toHaveLength(0);
    const settledView = engine.readQuestion(scopeId, SLUG);
    expect(section(settledView, "schedule")).toMatchObject({
      status: "active",
      text: BASELINE_TEXT,
      supportIds: [scheduleBelief.id],
    });
    expect(section(settledView, "exception").status).not.toBe("active");
    expect(section(settledView, "exception").text).toBeNull();

    const evidenceIds = engine.listEvidence(scopeId).map((evidence) => evidence.id).sort();
    expect(evidenceIds).toEqual(
      [scheduleEvidence.id, exceptionEvidence.id].sort(),
    );
    const settledRefreshOrderCount = refreshOrders().length;

    // One millisecond before the effective boundary the sweep is idle.
    clock.value = EFFECTIVE_AT - 1;
    expect(enqueueDueQuestions(engine, scopeId, human)).toBe(0);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount);
    expect(openRefreshOrders()).toHaveLength(0);
    expect(section(engine.readQuestion(scopeId, SLUG), "exception").text).toBeNull();

    // Reopen the store before the boundary: the future deadline must survive
    // process restart without becoming due early.
    engine.close();
    engine = openStore(dbPath, clock);
    expect(enqueueDueQuestions(engine, scopeId, human)).toBe(0);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount);
    expect(openRefreshOrders()).toHaveLength(0);
    expect(section(engine.readQuestion(scopeId, SLUG), "exception").status).not.toBe("active");

    // At the exact effective instant reads stay write-free and the exception
    // is still withheld until the scheduled repair runs.
    clock.value = EFFECTIVE_AT;
    const atBoundary = engine.readQuestion(scopeId, SLUG);
    expect(section(atBoundary, "exception").status).not.toBe("active");
    expect(section(atBoundary, "exception").text).toBeNull();
    expect(openRefreshOrders()).toHaveLength(0);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount);

    // The clock crossing produces exactly one bounded refresh intent.
    expect(enqueueDueQuestions(engine, scopeId, human)).toBe(1);
    expect(openRefreshOrders()).toHaveLength(1);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount + 1);
    expect(openRefreshOrders()[0]).toMatchObject({
      kind: "learning.refresh_question",
      status: "open",
      operation: { target: SLUG },
    });
    expect(
      listLearningWorkOrders(engine, scopeId, 100).map((order) => order.operation["target"]),
    ).toContain(SLUG);
    expect(engine.listEvidence(scopeId).map((evidence) => evidence.id).sort()).toEqual(evidenceIds);

    // Repeating the same clock does not create or coalesce another intent.
    expect(enqueueDueQuestions(engine, scopeId, human, 32)).toBe(0);
    expect(openRefreshOrders()).toHaveLength(1);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount + 1);
    expect(engine.listEvidence(scopeId).map((evidence) => evidence.id).sort()).toEqual(evidenceIds);

    // The existing learning refresh path repairs the projection with no new
    // ingestion and no model call.
    const repaired = await engine.drainLearningIntents(scopeId, 25, human);
    expect(repaired.failed).toEqual([]);
    expect(repaired.processed).toBe(1);
    expect(repaired.refreshed).toContainEqual({ slug: SLUG, outcome: "updated" });
    const afterRepair = engine.readQuestion(scopeId, SLUG);
    expect(section(afterRepair, "exception")).toMatchObject({
      status: "active",
      text: EXCEPTION_TEXT,
      supportIds: [exceptionBelief.id],
    });
    expect(section(afterRepair, "schedule")).toMatchObject({
      status: "active",
      text: BASELINE_TEXT,
      supportIds: [scheduleBelief.id],
    });
    expect(engine.listEvidence(scopeId).map((evidence) => evidence.id).sort()).toEqual(evidenceIds);

    // Unrelated later clock changes and repeated sweeps stay quiet.
    clock.value = EFFECTIVE_AT + 30_000;
    expect(enqueueDueQuestions(engine, scopeId, human)).toBe(0);
    expect(openRefreshOrders()).toHaveLength(0);
    expect(refreshOrders()).toHaveLength(settledRefreshOrderCount + 1);
    expect(engine.listEvidence(scopeId).map((evidence) => evidence.id).sort()).toEqual(evidenceIds);
    const afterLater = engine.readQuestion(scopeId, SLUG);
    expect(section(afterLater, "exception")).toMatchObject({
      status: "active",
      text: EXCEPTION_TEXT,
    });
    expect(
      engine.listWorkOrders(scopeId, { kind: "learning.refresh_question", status: "open" }),
    ).toHaveLength(0);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});
