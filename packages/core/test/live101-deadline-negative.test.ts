/**
 * p101-30 negative consumer test — a late record (recorded_at strictly after
 * the current clock) stays absent from maintained question membership and
 * repair scheduling until its recorded cutoff.
 *
 * Known-bad counterexample: a deadline sweep that keys only valid_at / expiry
 * or ignores recorded_at exposes the late exception before it was recorded
 * (or, if it only indexes currently-eligible members, never enqueues the
 * repair when the recorded cutoff arrives). The matched control advances the
 * same clock to the exact recorded cutoff: the late record becomes eligible,
 * enqueueDueQuestions enqueues exactly one coalesced refresh for the question,
 * and drain repairs the section without any new ingestion.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as core from "../src/index.ts";
import * as deadlineModule from "../src/question-deadlines.ts";
import {
  CortexEngine,
  generateKeypair,
  questionMembers,
  type PrincipalKeypair,
} from "../src/index.ts";

const T0 = 1_800_000_000_000;
const CUTOFF = T0 + 60_000;
const SLUG = "dispatch-routes";
const ORDINARY_KEY = "dispatch.route.ordinary";
const LATE_KEY = "dispatch.route.late";
const ORDINARY_CONTENT = "Ordinary parcels route through the Blue depot.";
const LATE_CONTENT = "Late exception routes refrigerated parcels through the Red depot.";

const dirs: string[] = [];
const engines = new Set<CortexEngine>();

afterEach(() => {
  for (const engine of engines) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  engines.clear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openEngine(dir: string, clock: { now: number }): CortexEngine {
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => clock.now });
  engines.add(engine);
  return engine;
}

function closeEngine(engine: CortexEngine): void {
  engines.delete(engine);
  engine.close();
}

type DeadlineModule = {
  enqueueDueQuestions?: (
    engine: CortexEngine,
    scopeId: string,
    signer: PrincipalKeypair,
    limit?: number,
  ) => number;
};

function enqueueDueQuestions(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): number {
  const direct = (deadlineModule as unknown as DeadlineModule).enqueueDueQuestions;
  const packaged = (core as unknown as DeadlineModule).enqueueDueQuestions;
  const fn = typeof direct === "function" ? direct : packaged;
  if (typeof fn !== "function") {
    throw new Error(
      "question-deadlines.ts must export enqueueDueQuestions(engine, scopeId, signer, limit?)",
    );
  }
  return fn(engine, scopeId, signer);
}

type View = ReturnType<CortexEngine["readQuestion"]>;

function section(view: View, sectionKey: string): View["sections"][number] {
  const found = view.sections.find((entry) => entry.sectionKey === sectionKey);
  if (!found) throw new Error(`missing section ${sectionKey}`);
  return found;
}

function totalChanges(engine: CortexEngine): number {
  const row = engine.db
    .prepare("SELECT total_changes() AS n")
    .get() as { n: number | bigint };
  return Number(row.n);
}

function refreshOrders(engine: CortexEngine, scopeId: string) {
  return engine.listWorkOrders(scopeId, { kind: "learning.refresh_question" });
}

function pendingRefreshOrders(engine: CortexEngine, scopeId: string) {
  return refreshOrders(engine, scopeId).filter(
    (order) => order.status === "open" || order.status === "claimed",
  );
}

describe("p101-30 late record absent before recorded cutoff", () => {
  test("late record stays out until exact recorded cutoff, then one repair intent appears without ingestion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-live101-deadline-negative-"));
    dirs.push(dir);
    const clock = { now: T0 };
    let engine = openEngine(dir, clock);
    const signer = generateKeypair("human:p101-30", "human");
    engine.registerPrincipal(signer);
    const scopeId = engine.createScope(
      { id: "scope:p101-30", name: "p101-30 time", kind: "private" },
      signer,
    ).id;

    // The late exception is effective before the earlier clock, but it is not
    // recorded until CUTOFF.
    clock.now = CUTOFF;
    const lateEvidence = await engine.recordEvidence(
      { scopeId, content: LATE_CONTENT, sourceUri: "https://dispatch.example/late" },
      signer,
    );
    const lateBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: LATE_KEY,
        content: LATE_CONTENT,
        derivedFrom: [lateEvidence.id],
        quotes: [LATE_CONTENT],
        validAt: T0 - 1_000,
      },
      signer,
    );

    // Return to the earlier clock before that record's recorded cutoff and
    // build the question from the older ordinary support only.
    clock.now = T0;
    const ordinaryEvidence = await engine.recordEvidence(
      { scopeId, content: ORDINARY_CONTENT, sourceUri: "https://dispatch.example/ordinary" },
      signer,
    );
    const ordinaryBelief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: ORDINARY_KEY,
        content: ORDINARY_CONTENT,
        derivedFrom: [ordinaryEvidence.id],
        quotes: [ORDINARY_CONTENT],
      },
      signer,
    );
    engine.defineQuestion(
      {
        scopeId,
        slug: SLUG,
        title: "Dispatch routes",
        question: "Where do ordinary and refrigerated parcels route?",
        sections: [
          { sectionKey: "ordinary", heading: "Ordinary", claimKeys: [ORDINARY_KEY] },
          { sectionKey: "late", heading: "Late", claimKeys: [LATE_KEY] },
        ],
      },
      signer,
    );
    await engine.refreshQuestion(
      scopeId,
      SLUG,
      engine.previewQuestion(scopeId, SLUG).revision,
      signer,
    );

    const ordinaryBaseline = section(engine.readQuestion(scopeId, SLUG), "ordinary");
    expect(ordinaryBaseline.status).toBe("active");
    expect(ordinaryBaseline.text).toBe(ORDINARY_CONTENT);
    expect(ordinaryBaseline.supportIds).toContain(ordinaryBelief.id);
    // The definition-scheduled initial refresh intent is settled once by the
    // manual publication; only pending refresh work remains relevant below.
    const settledInitialOrders = refreshOrders(engine, scopeId);
    expect(settledInitialOrders).toHaveLength(1);
    expect(settledInitialOrders[0]?.status).toBe("done");

    // Negative: before the recorded cutoff, the late record is not a member
    // of the question even though its valid-time interval already covers T0.
    expect(questionMembers(engine, scopeId, [LATE_KEY], T0)).toEqual({
      status: "unknown",
      beliefIds: [],
    });
    const lateBefore = section(engine.readQuestion(scopeId, SLUG), "late");
    expect(lateBefore.status).not.toBe("active");
    expect(lateBefore.text).toBeNull();
    expect(lateBefore.supportIds).not.toContain(lateBelief.id);

    // The due sweep must not enqueue anything before recorded_at, and a
    // repeated same-clock idle sweep must neither duplicate work nor write.
    const ordersBefore = engine.listWorkOrders(scopeId).length;
    expect(enqueueDueQuestions(engine, scopeId, signer)).toBe(0);
    expect(pendingRefreshOrders(engine, scopeId)).toHaveLength(0);
    expect(refreshOrders(engine, scopeId)).toHaveLength(settledInitialOrders.length);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(ordersBefore);
    const idleChanges = totalChanges(engine);
    expect(enqueueDueQuestions(engine, scopeId, signer)).toBe(0);
    expect(totalChanges(engine)).toBe(idleChanges);
    expect(engine.listWorkOrders(scopeId)).toHaveLength(ordersBefore);
    expect(section(engine.readQuestion(scopeId, SLUG), "late").status).not.toBe("active");

    // Reopen before the cutoff: historic store + process restart must keep
    // the late record absent and still see its scheduled future transition.
    closeEngine(engine);
    clock.now = CUTOFF;
    engine = openEngine(dir, clock);

    // Matched control: at the inclusive recorded cutoff the same record is
    // eligible, the section requires repair, and one due refresh is enqueued.
    expect(questionMembers(engine, scopeId, [LATE_KEY], CUTOFF)).toEqual({
      status: "ready",
      beliefIds: [lateBelief.id],
    });
    const lateAtCutoff = section(engine.readQuestion(scopeId, SLUG), "late");
    expect(lateAtCutoff.status).not.toBe("active");
    expect(lateAtCutoff.text).toBeNull();

    expect(enqueueDueQuestions(engine, scopeId, signer)).toBe(1);
    const dueOrders = pendingRefreshOrders(engine, scopeId);
    expect(dueOrders).toHaveLength(1);
    expect(dueOrders[0]?.operation["target"]).toBe(SLUG);
    expect(dueOrders[0]?.status).toBe("open");
    expect(refreshOrders(engine, scopeId)).toHaveLength(settledInitialOrders.length + 1);
    expect(enqueueDueQuestions(engine, scopeId, signer)).toBe(0);
    expect(pendingRefreshOrders(engine, scopeId)).toHaveLength(1);
    expect(refreshOrders(engine, scopeId)).toHaveLength(settledInitialOrders.length + 1);

    // Repair converges without new ingestion; the unaffected sibling stays.
    const drained = await engine.drainLearningIntents(scopeId, 10, signer);
    expect(drained.processed).toBe(1);
    expect(drained.refreshed.some((entry) => entry.slug === SLUG)).toBe(true);
    const repaired = engine.readQuestion(scopeId, SLUG);
    const lateAfter = section(repaired, "late");
    expect(lateAfter.status).toBe("active");
    expect(lateAfter.text).toBe(LATE_CONTENT);
    expect(lateAfter.supportIds).toContain(lateBelief.id);
    const ordinaryAfter = section(repaired, "ordinary");
    expect(ordinaryAfter.status).toBe("active");
    expect(ordinaryAfter.text).toBe(ORDINARY_CONTENT);
    expect(enqueueDueQuestions(engine, scopeId, signer)).toBe(0);
  });
});
