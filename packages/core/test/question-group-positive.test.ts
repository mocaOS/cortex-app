import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, buildLearningCandidate, consolidateObservationsDeterministic, generateKeypair, learningGroupKey } from "../src/index.ts";

const T0 = Date.UTC(2026, 11, 28, 18);
const dir = mkdtempSync(join(tmpdir(), "cortex-p92-17-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("p92-17 learning group positive", () => {
  test("learningGroupKey is canonical and keeps identities and time distinct", () => {
    const base = { scopeId: "scope:dispatch", subject: "dispatch/routes", attribute: "ordinary",
      context: "night shift", speakerId: "human:alice", role: "user",
      validAt: T0, invalidAt: T0 + 3_600_000 };
    const key = learningGroupKey(base);
    expect(key.length).toBeGreaterThan(0);
    expect(learningGroupKey({ ...base })).toBe(key);
    expect(learningGroupKey({ invalidAt: base.invalidAt, validAt: base.validAt, role: base.role,
      speakerId: base.speakerId, context: base.context, attribute: base.attribute,
      subject: base.subject, scopeId: base.scopeId })).toBe(key);
    for (const distinct of [
      { ...base, context: "day shift" }, { ...base, context: undefined },
      { ...base, speakerId: "human:bob" }, { ...base, role: "assistant" },
      { ...base, scopeId: "scope:other" }, { ...base, attribute: "cold" },
      { ...base, validAt: T0 + 1 }, { ...base, invalidAt: T0 + 3_600_001 },
    ]) expect(learningGroupKey(distinct)).not.toBe(key);
  });

  test("buildLearningCandidate groups promoted session evidence by scoped speaker and role", async () => {
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 + 10 });
    const human = generateKeypair("human:p92-17", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "p92-17 grouping", kind: "private" }, human).id;
    engine.grantContinuity(scopeId, human.principalId);
    engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "reject" }, human);
    const content = "Refrigerated parcels go to Green.";
    const sessionId = "session:p92-17";
    const event = (eventId: string, sequence: number, role: "user" | "assistant", speakerId: string) =>
      ({ eventId, sequence, role, content, timestamp: T0, speakerId, final: true as const });
    const appended = engine.appendLearningEvents({
      scopeId, sessionId, consent: true,
      events: [event("alice-1", 1, "user", "human:alice"), event("alice-2", 2, "user", "human:alice"),
        event("bob-1", 3, "user", "human:bob"), event("alice-assistant", 4, "assistant", "human:alice")],
    }, human);
    const evidenceIds: string[] = [];
    for (const receipt of appended.receipts) {
      if (!receipt.revision) throw new Error("staged receipt requires a revision");
      const promoted = await engine.promoteLearningEvent(
        { scopeId, sessionId, eventId: receipt.eventId, revision: receipt.revision, consent: true }, human);
      evidenceIds.push(promoted.evidenceId);
    }
    const candidates = evidenceIds.map((id) => buildLearningCandidate(engine, id));
    for (const [index, candidate] of candidates.entries()) {
      expect([candidate.scopeId, candidate.approvedByHuman === true]).toEqual([scopeId, false]);
      const sourceIds = [candidate.evidenceId, ...(candidate.sources ?? []).map((s) => s.evidenceId)];
      expect(sourceIds).toContain(evidenceIds[index]!);
    }
    const result = consolidateObservationsDeterministic(candidates);
    expect(result.rejectedCandidates).toEqual([]);
    expect(result.observations).toHaveLength(3);
    const sourceSets = result.observations.map((o) => o.sources.map((s) => s.evidenceId).sort());
    expect(sourceSets).toContainEqual([evidenceIds[0]!, evidenceIds[1]!].sort());
    for (const observation of result.observations) {
      expect([observation.value, observation.standing, observation.authoritativePolicy]).toEqual([content, "proposed", false]);
      for (const source of observation.sources) expect(source.quote.length > 0 && content.includes(source.quote)).toBe(true);
    }
    engine.close();
  });
});
